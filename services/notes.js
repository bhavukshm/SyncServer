const crypto = require("node:crypto");
const fsp = require("node:fs/promises");
const path = require("node:path");
const Database = require("better-sqlite3");
const { WebSocket, WebSocketServer } = require("ws");
const {
  HttpError,
  extractToken,
  readJsonBody,
  timingSafeEqualStr,
} = require("../lib/http");

function mapNote(row) {
  return {
    id: row.id,
    ownerId: row.owner_id,
    title: row.title,
    content: row.content,
    format: row.format,
    tags: JSON.parse(row.tags),
    revision: row.revision,
    deleted: row.deleted === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

class NotesAdapter {
  constructor(config) {
    this.name = "notes";
    this.dataDir = path.resolve(config.notesDataDir || path.join(config.dataDir, "notes"));
    this.dbPath = path.resolve(config.notesDbPath || path.join(this.dataDir, "db.sqlite"));
    this.apiToken = config.notesApiToken || config.apiToken || "";
    this.adminToken = config.adminToken || "";
    this.defaultUserId = config.defaultUserId || "local-user";
    this.maxBytes = config.notesMaxBytes || 5 * 1024 * 1024;
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        try {
          if (JSON.parse(raw.toString("utf8")).type === "ping") {
            ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
          }
        } catch {}
      });
    });
  }

  async init() {
    await fsp.mkdir(path.dirname(this.dbPath), { recursive: true });
    this.db = new Database(this.dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        format TEXT NOT NULL DEFAULT 'markdown',
        tags TEXT NOT NULL DEFAULT '[]',
        revision INTEGER NOT NULL DEFAULT 1,
        deleted INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notes_owner_updated ON notes(owner_id, updated_at);
    `);
  }

  async shutdown() {
    for (const c of this.wss.clients) c.close(1001, "Server shutting down");
    await new Promise((resolve) => this.wss.close(() => resolve()));
    if (this.db && this.db.open) this.db.close();
  }

  healthCheck() {
    const total = this.db.prepare("SELECT COUNT(*) AS cnt FROM notes").get().cnt;
    const active = this.db.prepare("SELECT COUNT(*) AS cnt FROM notes WHERE deleted = 0").get().cnt;
    return {
      service: this.name,
      status: "ok",
      details: { totalNotes: total, activeNotes: active, connectedSockets: this.wss.clients.size },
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
      return { service: this.name, ok: true, backupDir: destDir, files: [dbBackupPath], durationMs: Date.now() - start };
    } catch (err) {
      return { service: this.name, ok: false, backupDir: destDir, durationMs: Date.now() - start, error: err.message };
    }
  }

  authenticate(req, query) {
    const token = extractToken(req, query);
    if (token && this.adminToken && timingSafeEqualStr(token, this.adminToken)) {
      return this.defaultUserId;
    }
    if (this.apiToken) {
      if (!token || !timingSafeEqualStr(token, this.apiToken)) {
        throw new HttpError(401, "Invalid or missing Bearer token", "UNAUTHORIZED");
      }
    }
    return this.defaultUserId;
  }

  upsertNote(input) {
    const run = this.db.transaction(() => {
      const row = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(input.id);
      const now = Date.now();

      if (!row) {
        if (input.expectedRevision !== undefined && input.expectedRevision > 0) {
          return { conflict: true, created: false, note: null };
        }
        this.db
          .prepare(
            "INSERT INTO notes (id, owner_id, title, content, format, tags, revision, deleted, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?)"
          )
          .run(
            input.id,
            input.ownerId,
            input.title || "",
            input.content,
            input.format || "markdown",
            JSON.stringify(input.tags || []),
            now,
            now
          );
        return { conflict: false, created: true, note: mapNote(this.db.prepare("SELECT * FROM notes WHERE id = ?").get(input.id)) };
      }

      if (input.expectedRevision !== undefined && row.revision !== input.expectedRevision) {
        return { conflict: true, created: false, note: mapNote(row) };
      }

      const nextRev = row.revision + 1;
      this.db
        .prepare(
          "UPDATE notes SET title = ?, content = ?, format = ?, tags = ?, revision = ?, deleted = 0, updated_at = ? WHERE id = ?"
        )
        .run(
          input.title ?? row.title,
          input.content,
          input.format ?? row.format,
          JSON.stringify(input.tags ?? JSON.parse(row.tags)),
          nextRev,
          now,
          input.id
        );
      return { conflict: false, created: false, note: mapNote(this.db.prepare("SELECT * FROM notes WHERE id = ?").get(input.id)) };
    });
    return run();
  }

  async handleHttp(req, res) {
    const ctx = req.syncContext;
    const method = req.method.toUpperCase();
    const subPath = ctx.subPath;

    if (method === "GET" && (subPath === "/health" || (subPath === "/" && ctx.query.get("action") === "health"))) {
      return res.json({ ok: true, ...this.healthCheck() });
    }
    if (method === "GET" && subPath === "/") {
      return res.json({ ok: true, service: this.name, endpoints: ["/notes", "/notes/:id", "/notes/sync"] });
    }

    const ownerId = this.authenticate(req, ctx.query);

    if (method === "POST" && subPath === "/notes/sync") {
      const body = await readJsonBody(req, this.maxBytes);
      const applied = [];
      const conflicts = [];
      for (const ch of body.changes || []) {
        if (!ch.id) continue;
        const result = this.upsertNote({
          id: ch.id,
          ownerId,
          title: ch.title,
          content: ch.content ?? "",
          format: ch.format,
          tags: ch.tags,
          expectedRevision: ch.expectedRevision,
        });
        if (result.conflict) conflicts.push({ id: ch.id, current: result.note });
        else if (result.note) applied.push(result.note);
      }
      const since = Number(body.since || 0);
      const rows = this.db
        .prepare("SELECT * FROM notes WHERE owner_id = ? AND updated_at > ? ORDER BY updated_at ASC")
        .all(ownerId, since);
      return res.status(conflicts.length ? 207 : 200).json({
        ok: conflicts.length === 0,
        serverTime: Date.now(),
        applied,
        conflicts,
        serverChanges: rows.map(mapNote),
      });
    }

    if (subPath === "/notes") {
      if (method === "GET") {
        const since = Number(ctx.query.get("since") || 0);
        const includeDeleted = ctx.query.get("includeDeleted") === "true";
        const sql = includeDeleted
          ? "SELECT * FROM notes WHERE owner_id = ? AND updated_at > ? ORDER BY updated_at ASC"
          : "SELECT * FROM notes WHERE owner_id = ? AND deleted = 0 AND updated_at > ? ORDER BY updated_at ASC";
        const rows = this.db.prepare(sql).all(ownerId, since);
        return res.json({ ok: true, serverTime: Date.now(), notes: rows.map(mapNote) });
      }
      if (method === "POST") {
        const body = await readJsonBody(req, this.maxBytes);
        const id = String(body.id || crypto.randomUUID()).trim();
        if (typeof body.content !== "string") throw new HttpError(400, "Missing 'content'", "MISSING_CONTENT");
        const result = this.upsertNote({ ...body, id, ownerId });
        if (result.conflict) return res.status(409).json({ ok: false, code: "CONFLICT", current: result.note });
        this.broadcast({ type: "note/updated", note: result.note });
        return res.status(result.created ? 201 : 200).json({ ok: true, note: result.note });
      }
    }

    const itemMatch = subPath.match(/^\/notes\/(.+)$/);
    if (itemMatch) {
      const id = decodeURIComponent(itemMatch[1]);
      if (method === "GET") {
        const row = this.db.prepare("SELECT * FROM notes WHERE id = ? AND deleted = 0").get(id);
        if (!row) throw new HttpError(404, "Note not found", "NOT_FOUND");
        return res.json({ ok: true, note: mapNote(row) });
      }
      if (method === "PUT") {
        const body = await readJsonBody(req, this.maxBytes);
        if (typeof body.content !== "string") throw new HttpError(400, "Missing 'content'", "MISSING_CONTENT");
        const ifMatch = req.headers["if-match"];
        const expectedRevision =
          typeof body.expectedRevision === "number"
            ? body.expectedRevision
            : typeof ifMatch === "string"
              ? Number.parseInt(ifMatch.replace(/["'W/]/g, ""), 10)
              : undefined;
        const result = this.upsertNote({ ...body, id, ownerId, expectedRevision });
        if (result.conflict) return res.status(409).json({ ok: false, code: "CONFLICT", current: result.note });
        this.broadcast({ type: "note/updated", note: result.note });
        return res.status(result.created ? 201 : 200).json({ ok: true, note: result.note });
      }
      if (method === "DELETE") {
        const row = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id);
        if (!row) throw new HttpError(404, "Note not found", "NOT_FOUND");
        const now = Date.now();
        this.db.prepare("UPDATE notes SET deleted = 1, content = '', revision = ?, updated_at = ? WHERE id = ?").run(row.revision + 1, now, id);
        const note = mapNote(this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id));
        this.broadcast({ type: "note/deleted", note });
        return res.json({ ok: true, note });
      }
    }

    return res.status(404).json({ ok: false, error: `Unknown notes route: ${method} ${subPath}` });
  }

  async handleUpgrade(req, socket, head) {
    try {
      this.authenticate(req, req.syncContext.query);
    } catch (err) {
      socket.write(`HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n${err.message}`);
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit("connection", ws, req));
  }

  broadcast(payload) {
    if (this.wss.clients.size === 0) return;
    const frame = JSON.stringify(payload);
    for (const c of this.wss.clients) {
      if (c.readyState === WebSocket.OPEN) c.send(frame);
    }
  }
}

module.exports = { NotesAdapter };
