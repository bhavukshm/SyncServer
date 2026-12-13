const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const Database = require("better-sqlite3");
const { createRemoteJWKSet, jwtVerify } = require("jose");
const { WebSocket, WebSocketServer } = require("ws");
const {
  HttpError,
  extractToken,
  readJsonBody,
  readRawBody,
  timingSafeEqualStr,
} = require("../lib/http");

function stripApiPrefix(subPath) {
  if (subPath === "/api") return "/";
  if (subPath.startsWith("/api/")) return subPath.slice("/api".length);
  return subPath;
}

function sanitizeKeySegment(raw) {
  const cleaned = String(raw || "").replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new HttpError(400, "Invalid identifier", "INVALID_IDENTIFIER");
  }
  return cleaned;
}

class LogseqAdapter {
  constructor(config) {
    this.name = "logseq";
    this.dataDir = path.resolve(config.logseqDataDir || path.join(config.dataDir, "logseq"));
    this.dbPath = path.resolve(config.logseqDbPath || path.join(this.dataDir, "db.sqlite"));
    this.assetsDir = path.resolve(config.logseqAssetsDir || path.join(this.dataDir, "assets"));
    this.maxAssetBytes = config.logseqMaxAssetBytes || 100 * 1024 * 1024;
    this.baseUrl = config.baseUrl;
    this.adminToken = config.adminToken || "";
    this.apiToken = config.logseqApiToken || config.apiToken || "";
    this.authMode = (config.logseqAuthMode || "bypass").toLowerCase();
    this.jwtSecret = config.logseqJwtSecret || "";
    this.cognitoJwksUrl = config.cognitoJwksUrl || "";
    this.cognitoIssuer = config.cognitoIssuer || "";
    this.cognitoClientId = config.cognitoClientId || "";
    this.defaultUserId = config.defaultUserId || "local-user";
    this.jwksCache = new Map();
    this.graphSubscribers = new Map();
    this.wss = new WebSocketServer({ noServer: true });
    this.setupWebSocketServer();
  }

  async init() {
    await fsp.mkdir(path.dirname(this.dbPath), { recursive: true });
    await fsp.mkdir(this.assetsDir, { recursive: true });

    this.db = new Database(this.dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS graphs (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        name TEXT NOT NULL,
        head_tx INTEGER NOT NULL DEFAULT 0,
        metadata TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        graph_id TEXT NOT NULL REFERENCES graphs(id) ON DELETE CASCADE,
        tx_id INTEGER NOT NULL,
        client_id TEXT,
        author_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(graph_id, tx_id)
      );
      CREATE INDEX IF NOT EXISTS idx_tx_graph_txid ON transactions(graph_id, tx_id);
      CREATE TABLE IF NOT EXISTS assets (
        asset_key TEXT PRIMARY KEY,
        graph_id TEXT NOT NULL REFERENCES graphs(id) ON DELETE CASCADE,
        owner_id TEXT NOT NULL,
        filename TEXT,
        content_type TEXT,
        size INTEGER NOT NULL,
        checksum_sha256 TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        storage_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  async shutdown() {
    for (const client of this.wss.clients) {
      client.close(1001, "Server shutting down");
    }
    await new Promise((resolve) => this.wss.close(() => resolve()));
    if (this.db && this.db.open) this.db.close();
  }

  healthCheck() {
    const graphs = this.db.prepare("SELECT COUNT(*) AS cnt FROM graphs").get().cnt;
    const txs = this.db.prepare("SELECT COUNT(*) AS cnt FROM transactions").get().cnt;
    const assets = this.db.prepare("SELECT COUNT(*) AS cnt FROM assets").get().cnt;
    return {
      service: this.name,
      status: "ok",
      details: {
        authMode: this.authMode,
        connectedSockets: this.wss.clients.size,
        graphs,
        txs,
        assets,
      },
      timestamp: new Date().toISOString(),
    };
  }

  async backup(targetDir) {
    const start = Date.now();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const destDir = targetDir
      ? path.join(targetDir, this.name)
      : path.join(this.dataDir, "backups", stamp);
    try {
      await fsp.mkdir(destDir, { recursive: true });
      const dbBackupPath = path.join(destDir, "db.sqlite");
      await this.db.backup(dbBackupPath);
      const assetsBackupDir = path.join(destDir, "assets");
      await fsp.mkdir(assetsBackupDir, { recursive: true });
      if (fs.existsSync(this.assetsDir)) {
        await fsp.cp(this.assetsDir, assetsBackupDir, { recursive: true, force: true });
      }
      return {
        service: this.name,
        ok: true,
        backupDir: destDir,
        files: [dbBackupPath, assetsBackupDir],
        durationMs: Date.now() - start,
      };
    } catch (err) {
      return {
        service: this.name,
        ok: false,
        backupDir: destDir,
        durationMs: Date.now() - start,
        error: err.message,
      };
    }
  }

  async authenticateToken(token) {
    if (token && this.adminToken && timingSafeEqualStr(token, this.adminToken)) {
      return { userId: this.defaultUserId, isAdmin: true };
    }

    if (this.authMode === "bypass") {
      if (!this.apiToken) {
        return { userId: this.defaultUserId, isAdmin: false };
      }
      if (!token || !timingSafeEqualStr(token, this.apiToken)) {
        throw new HttpError(401, "Invalid or missing Bearer token", "UNAUTHORIZED");
      }
      return { userId: this.defaultUserId, isAdmin: false };
    }

    if (!token) throw new HttpError(401, "Missing JWT Bearer token", "UNAUTHORIZED");

    try {
      let payload;
      if (this.authMode === "jwt" && this.jwtSecret) {
        ({ payload } = await jwtVerify(token, new TextEncoder().encode(this.jwtSecret)));
      } else if (this.cognitoJwksUrl) {
        let jwks = this.jwksCache.get(this.cognitoJwksUrl);
        if (!jwks) {
          jwks = createRemoteJWKSet(new URL(this.cognitoJwksUrl));
          this.jwksCache.set(this.cognitoJwksUrl, jwks);
        }
        ({ payload } = await jwtVerify(
          token,
          jwks,
          this.cognitoIssuer ? { issuer: this.cognitoIssuer } : {}
        ));
        if (this.cognitoClientId) {
          const cid = payload.client_id || (Array.isArray(payload.aud) ? payload.aud[0] : payload.aud);
          if (cid && cid !== this.cognitoClientId) {
            throw new HttpError(401, "Cognito client_id mismatch", "UNAUTHORIZED");
          }
        }
      } else {
        throw new HttpError(500, "JWT/Cognito verifier not configured", "CONFIG_ERROR");
      }

      return {
        userId: String(payload.sub || payload["cognito:username"] || payload.email || this.defaultUserId),
        isAdmin: false,
      };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(401, "Invalid or expired JWT token", "UNAUTHORIZED");
    }
  }

  async authenticateRequest(req, query) {
    const adminHeader = req.headers["x-db-sync-admin-token"];
    if (typeof adminHeader === "string" && this.adminToken && timingSafeEqualStr(adminHeader, this.adminToken)) {
      return { userId: this.defaultUserId, isAdmin: true };
    }
    return this.authenticateToken(extractToken(req, query));
  }

  ensureGraph(id, ownerId, name) {
    const existing = this.db.prepare("SELECT * FROM graphs WHERE id = ?").get(id);
    if (existing) {
      if (existing.owner_id !== ownerId) {
        throw new HttpError(403, "Graph belongs to another user", "FORBIDDEN");
      }
      return existing;
    }
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO graphs (id, owner_id, name, head_tx, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)"
      )
      .run(id, ownerId, name || id, now, now);
    return this.db.prepare("SELECT * FROM graphs WHERE id = ?").get(id);
  }

  appendTx(graphId, authorId, clientId, payload) {
    const run = this.db.transaction(() => {
      const graph = this.db.prepare("SELECT * FROM graphs WHERE id = ?").get(graphId);
      if (!graph) throw new HttpError(404, `Graph '${graphId}' not found`, "GRAPH_NOT_FOUND");
      const nextTx = graph.head_tx + 1;
      const now = Date.now();
      const info = this.db
        .prepare(
          "INSERT INTO transactions (graph_id, tx_id, client_id, author_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)"
        )
        .run(graphId, nextTx, clientId || null, authorId, JSON.stringify(payload), now);
      this.db.prepare("UPDATE graphs SET head_tx = ?, updated_at = ? WHERE id = ?").run(nextTx, now, graphId);
      return {
        headTx: nextTx,
        tx: {
          id: Number(info.lastInsertRowid),
          graphId,
          txId: nextTx,
          clientId: clientId || null,
          authorId,
          payload,
          createdAt: now,
        },
      };
    });
    return run();
  }

  pullTxs(graphId, afterTx = 0, limit = 500) {
    const graph = this.db.prepare("SELECT * FROM graphs WHERE id = ?").get(graphId);
    if (!graph) throw new HttpError(404, `Graph '${graphId}' not found`, "GRAPH_NOT_FOUND");
    const rows = this.db
      .prepare("SELECT * FROM transactions WHERE graph_id = ? AND tx_id > ? ORDER BY tx_id ASC LIMIT ?")
      .all(graphId, afterTx, Math.max(1, Math.min(limit, 5000)));
    return {
      headTx: graph.head_tx,
      txs: rows.map((r) => ({
        id: r.id,
        graphId: r.graph_id,
        txId: r.tx_id,
        clientId: r.client_id,
        authorId: r.author_id,
        payload: JSON.parse(r.payload),
        createdAt: r.created_at,
      })),
    };
  }

  async handleHttp(req, res) {
    const ctx = req.syncContext;
    const subPath = stripApiPrefix(ctx.subPath);
    const method = req.method.toUpperCase();

    if (method === "GET" && (subPath === "/health" || (subPath === "/" && ctx.query.get("action") === "health"))) {
      return res.json({ ok: true, ...this.healthCheck() });
    }

    if (method === "GET" && subPath === "/") {
      return res.json({
        ok: true,
        service: this.name,
        protocol: "logseq-db-sync",
        endpoints: ["/graphs", "/graphs/:id/txs", "/assets", "/type?service=logseq (WS)"],
      });
    }

    const user = await this.authenticateRequest(req, ctx.query);

    if (subPath === "/graphs" && method === "GET") {
      const rows = user.isAdmin
        ? this.db.prepare("SELECT * FROM graphs ORDER BY updated_at DESC").all()
        : this.db.prepare("SELECT * FROM graphs WHERE owner_id = ? ORDER BY updated_at DESC").all(user.userId);
      return res.json({ ok: true, graphs: rows });
    }

    if (subPath === "/graphs" && method === "POST") {
      const body = await readJsonBody(req);
      const id = String(body.id || body.graphId || "").trim();
      if (!id) throw new HttpError(400, "Missing graph 'id'", "MISSING_GRAPH_ID");
      const graph = this.ensureGraph(id, user.userId, body.name);
      return res.status(201).json({ ok: true, graph });
    }

    const txMatch = subPath.match(/^\/graphs\/([^/]+)\/(txs|tx\/batch|tx\/pull)$/);
    if (txMatch) {
      const graphId = decodeURIComponent(txMatch[1]);
      const action = txMatch[2];
      this.ensureGraph(graphId, user.userId);

      if (method === "GET" || action === "tx/pull") {
        const since = Math.max(0, Number.parseInt(ctx.query.get("since") || ctx.query.get("afterTx") || "0", 10) || 0);
        const result = this.pullTxs(graphId, since);
        return res.json({ ok: true, graphId, ...result });
      }
      if (method === "POST") {
        const body = await readJsonBody(req, 10 * 1024 * 1024);
        const payload = body.txs ?? body.ops ?? body.payload ?? body;
        const appended = this.appendTx(graphId, user.userId, body.clientId, payload);
        this.broadcastTx(graphId, appended.headTx, appended.tx);
        return res.json({ ok: true, graphId, ...appended });
      }
    }

    if (subPath === "/assets" && method === "POST") {
      const body = await readJsonBody(req);
      const action = String(body.action || "").toLowerCase();
      const graphId = String(body.graphId || body.graph_id || "").trim();

      if (action === "prepare") {
        if (!graphId) throw new HttpError(400, "Missing 'graphId'", "MISSING_GRAPH_ID");
        this.ensureGraph(graphId, user.userId);
        const safeGraph = sanitizeKeySegment(graphId);
        const safeAsset = sanitizeKeySegment(body.assetKey || body.key || body.checksum || crypto.randomUUID());
        const assetKey = body.assetKey ? String(body.assetKey).replace(/^\/+/, "") : `${safeGraph}/${safeAsset}`;
        const storagePath = path.join(safeGraph, safeAsset);
        const now = Date.now();
        this.db
          .prepare(
            `INSERT INTO assets (asset_key, graph_id, owner_id, filename, content_type, size, checksum_sha256, status, storage_path, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
             ON CONFLICT(asset_key) DO UPDATE SET size = excluded.size, checksum_sha256 = excluded.checksum_sha256, status = 'pending', updated_at = excluded.updated_at`
          )
          .run(
            assetKey,
            graphId,
            user.userId,
            body.filename || null,
            body.contentType || "application/octet-stream",
            Number(body.size || 0),
            String(body.checksum || body.sha256 || "any"),
            storagePath,
            now,
            now
          );
        const uploadUrl = `${this.baseUrl}/type/assets/${encodeURIComponent(assetKey)}?service=logseq`;
        return res.json({
          ok: true,
          action: "prepare",
          assetKey,
          uploadUrl,
          method: "PUT",
          headers: {
            "content-type": body.contentType || "application/octet-stream",
            "x-amz-meta-checksum": String(body.checksum || body.sha256 || "any"),
          },
        });
      }

      if (action === "complete") {
        const assetKey = String(body.assetKey || body.key || "").trim();
        const asset = this.db.prepare("SELECT * FROM assets WHERE asset_key = ?").get(assetKey);
        if (!asset) throw new HttpError(404, "Asset not found", "ASSET_NOT_FOUND");
        this.db.prepare("UPDATE assets SET status = 'complete', updated_at = ? WHERE asset_key = ?").run(Date.now(), assetKey);
        return res.json({ ok: true, action: "complete", asset: { ...asset, status: "complete" } });
      }

      throw new HttpError(400, "Expected action 'prepare' or 'complete'", "INVALID_ACTION");
    }

    const assetMatch = subPath.match(/^\/assets\/(.+)$/);
    if (assetMatch) {
      const assetKey = decodeURIComponent(assetMatch[1]);
      if (method === "PUT" || method === "POST") {
        const body = await readRawBody(req, this.maxAssetBytes);
        const sha256 = crypto.createHash("sha256").update(body).digest("hex");
        const expected = req.headers["x-amz-meta-checksum"];
        if (typeof expected === "string" && expected !== "any" && expected.toLowerCase() !== sha256) {
          throw new HttpError(400, "Checksum mismatch", "CHECKSUM_MISMATCH");
        }
        let asset = this.db.prepare("SELECT * FROM assets WHERE asset_key = ?").get(assetKey);
        if (!asset) {
          const graphId = assetKey.includes("/") ? assetKey.split("/")[0] : "default";
          this.ensureGraph(graphId, user.userId);
          const relPath = path.join(sanitizeKeySegment(graphId), sanitizeKeySegment(assetKey));
          const now = Date.now();
          this.db
            .prepare(
              "INSERT INTO assets (asset_key, graph_id, owner_id, content_type, size, checksum_sha256, status, storage_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'complete', ?, ?, ?)"
            )
            .run(assetKey, graphId, user.userId, req.headers["content-type"] || "application/octet-stream", body.length, sha256, relPath, now, now);
          asset = this.db.prepare("SELECT * FROM assets WHERE asset_key = ?").get(assetKey);
        }
        const diskPath = path.resolve(this.assetsDir, asset.storage_path);
        await fsp.mkdir(path.dirname(diskPath), { recursive: true });
        await fsp.writeFile(diskPath, body);
        this.db
          .prepare("UPDATE assets SET size = ?, checksum_sha256 = ?, status = 'complete', updated_at = ? WHERE asset_key = ?")
          .run(body.length, sha256, Date.now(), assetKey);
        res.setHeader("ETag", `"${sha256}"`);
        return res.json({ ok: true, assetKey, size: body.length, sha256 });
      }

      if (method === "GET") {
        const asset = this.db.prepare("SELECT * FROM assets WHERE asset_key = ?").get(assetKey);
        if (!asset) throw new HttpError(404, "Asset not found", "ASSET_NOT_FOUND");
        const diskPath = path.resolve(this.assetsDir, asset.storage_path);
        if (!fs.existsSync(diskPath)) throw new HttpError(404, "Asset binary missing", "ASSET_NOT_FOUND");
        res.setHeader("Content-Type", asset.content_type || "application/octet-stream");
        res.setHeader("Content-Length", String(asset.size));
        res.setHeader("ETag", `"${asset.checksum_sha256}"`);
        return fs.createReadStream(diskPath).pipe(res);
      }

      if (method === "DELETE") {
        const asset = this.db.prepare("SELECT * FROM assets WHERE asset_key = ?").get(assetKey);
        if (!asset) throw new HttpError(404, "Asset not found", "ASSET_NOT_FOUND");
        const diskPath = path.resolve(this.assetsDir, asset.storage_path);
        if (fs.existsSync(diskPath)) await fsp.rm(diskPath, { force: true });
        this.db.prepare("DELETE FROM assets WHERE asset_key = ?").run(assetKey);
        return res.json({ ok: true, deleted: assetKey });
      }
    }

    const graphMatch = subPath.match(/^\/graphs\/([^/]+)$/);
    if (graphMatch) {
      const graphId = decodeURIComponent(graphMatch[1]);
      const graph = this.db.prepare("SELECT * FROM graphs WHERE id = ?").get(graphId);
      if (!graph) throw new HttpError(404, "Graph not found", "GRAPH_NOT_FOUND");
      if (method === "GET") return res.json({ ok: true, graph });
      if (method === "DELETE") {
        this.db.prepare("DELETE FROM graphs WHERE id = ?").run(graphId);
        return res.json({ ok: true, deleted: graphId });
      }
    }

    return res.status(404).json({ ok: false, error: `Unknown Logseq route: ${method} ${subPath}` });
  }

  async handleUpgrade(req, socket, head) {
    const ctx = req.syncContext;
    let user = null;
    try {
      user = await this.authenticateRequest(req, ctx.query);
    } catch (err) {
      if (extractToken(req, ctx.query)) {
        socket.write(`HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n${err.message}`);
        socket.destroy();
        return;
      }
    }

    const subPath = stripApiPrefix(ctx.subPath);
    const match = subPath.match(/^\/ws\/([^/]+)$/) || subPath.match(/^\/graphs\/([^/]+)\/ws$/);
    const graphId = match?.[1] ? decodeURIComponent(match[1]) : ctx.query.get("graphId") || ctx.query.get("graph_id");

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit("connection", ws, req, { user, graphId, clientId: ctx.query.get("clientId") });
    });
  }

  setupWebSocketServer() {
    this.wss.on("connection", (ws, _req, init) => {
      const session = { ws, user: init.user, graphId: init.graphId, clientId: init.clientId };
      if (session.user && session.graphId) {
        this.ensureGraph(session.graphId, session.user.userId);
        this.subscribe(session.graphId, session);
      }

      ws.on("message", async (raw) => {
        try {
          const msg = JSON.parse(raw.toString("utf8"));
          const type = msg.type || "";

          if (type === "ping") {
            return ws.send(JSON.stringify({ type: "pong", requestId: msg.requestId, ts: Date.now() }));
          }
          if (type === "auth") {
            session.user = await this.authenticateToken(msg.token || null);
            const target = msg.graphId || msg.graph_id || session.graphId;
            if (target) {
              this.ensureGraph(target, session.user.userId);
              this.subscribe(target, session);
            }
            return ws.send(JSON.stringify({ type: "auth/ok", requestId: msg.requestId, userId: session.user.userId }));
          }
          if (!session.user) {
            throw new HttpError(401, "WebSocket not authenticated", "UNAUTHORIZED");
          }

          const graphId = msg.graphId || msg.graph_id || session.graphId;
          if (!graphId) throw new HttpError(400, "Missing graphId", "MISSING_GRAPH_ID");
          const graph = this.ensureGraph(graphId, session.user.userId, msg.name);
          this.subscribe(graphId, session);

          if (type === "join" || type === "subscribe") {
            return ws.send(JSON.stringify({ type: "join/ok", requestId: msg.requestId, graphId, headTx: graph.head_tx }));
          }
          if (type === "pull") {
            const afterTx = Math.max(0, Number(msg.afterTx ?? msg.sinceTx ?? msg.since ?? 0) || 0);
            const result = this.pullTxs(graphId, afterTx, msg.limit);
            return ws.send(JSON.stringify({ type: "pull/ok", requestId: msg.requestId, graphId, ...result }));
          }
          if (type === "tx/batch" || type === "tx") {
            const payload = msg.txs ?? msg.ops ?? msg.payload;
            const appended = this.appendTx(graphId, session.user.userId, msg.clientId || session.clientId, payload);
            ws.send(JSON.stringify({ type: "tx/ok", requestId: msg.requestId, graphId, headTx: appended.headTx, txId: appended.tx.txId, tx: appended.tx }));
            this.broadcastTx(graphId, appended.headTx, appended.tx, ws);
            return;
          }

          ws.send(JSON.stringify({ type: "error", requestId: msg.requestId, error: `Unsupported type '${type}'` }));
        } catch (err) {
          ws.send(JSON.stringify({ type: "error", code: err.code || "WS_ERROR", error: err.message }));
        }
      });

      ws.on("close", () => this.unsubscribe(session));
    });
  }

  subscribe(graphId, session) {
    if (session.graphId && session.graphId !== graphId) this.unsubscribe(session);
    session.graphId = graphId;
    if (!this.graphSubscribers.has(graphId)) this.graphSubscribers.set(graphId, new Set());
    this.graphSubscribers.get(graphId).add(session);
  }

  unsubscribe(session) {
    if (!session.graphId) return;
    const set = this.graphSubscribers.get(session.graphId);
    if (set) {
      set.delete(session);
      if (set.size === 0) this.graphSubscribers.delete(session.graphId);
    }
    session.graphId = null;
  }

  broadcastTx(graphId, headTx, tx, excludeWs) {
    const subs = this.graphSubscribers.get(graphId);
    if (!subs) return;
    const frame = JSON.stringify({ type: "tx/batch", graphId, headTx, txId: tx.txId, tx });
    for (const sub of subs) {
      if (sub.ws !== excludeWs && sub.ws.readyState === WebSocket.OPEN) sub.ws.send(frame);
    }
  }
}

module.exports = { LogseqAdapter };
