import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import type { Request, Response } from "express";
import { WebSocket, WebSocketServer } from "ws";
import {
  HttpError,
  readJsonBody,
  readRawBody,
  sendError,
  sendJson,
} from "../../core/http-utils.js";
import type { Logger } from "../../core/logger.js";
import type {
  BackupResult,
  GatewayConfig,
  GatewayIncomingMessage,
  HealthStatus,
  ServiceAdapter,
  ServiceContext,
} from "../../core/types.js";
import { LogseqAuthenticator, type AuthenticatedUser } from "./auth.js";
import { LogseqStorage, type TransactionRecord } from "./storage.js";

interface WsSession {
  ws: WebSocket;
  user: AuthenticatedUser | null;
  graphId: string | null;
  clientId: string | null;
}

interface WsIncomingPayload {
  type?: string;
  requestId?: string;
  token?: string;
  graphId?: string;
  graph_id?: string;
  clientId?: string;
  client_id?: string;
  afterTx?: number;
  sinceTx?: number;
  since?: number;
  tx?: number;
  limit?: number;
  ops?: unknown;
  txs?: unknown;
  payload?: unknown;
  name?: string;
}

function stripApiPrefix(subPath: string): string {
  if (subPath === "/api") return "/";
  if (subPath.startsWith("/api/")) return subPath.slice("/api".length);
  return subPath;
}

function sendWsJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export class LogseqAdapter implements ServiceAdapter {
  readonly name = "logseq";
  private readonly storage: LogseqStorage;
  private readonly auth: LogseqAuthenticator;
  private readonly wss: WebSocketServer;
  private readonly graphSubscribers = new Map<string, Set<WsSession>>();

  constructor(
    private readonly config: GatewayConfig,
    private readonly logger: Logger
  ) {
    this.storage = new LogseqStorage(config.logseq.dbPath, config.logseq.assetsDir);
    this.auth = new LogseqAuthenticator(config.logseq, config.adminToken);
    this.wss = new WebSocketServer({ noServer: true });
    this.setupWebSocketServer();
  }

  async init(): Promise<void> {
    await this.storage.init();
    this.logger.info("Logseq DB sync adapter initialized", {
      dbPath: this.config.logseq.dbPath,
      assetsDir: this.config.logseq.assetsDir,
      authMode: this.config.logseq.authMode,
    });
  }

  async shutdown(): Promise<void> {
    for (const client of this.wss.clients) {
      client.close(1001, "Server shutting down");
    }
    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
    this.storage.close();
  }

  healthCheck(): HealthStatus {
    try {
      const stats = this.storage.getStats();
      return {
        service: this.name,
        status: "ok",
        details: {
          authMode: this.config.logseq.authMode,
          connectedSockets: this.wss.clients.size,
          ...stats,
        },
        timestamp: new Date().toISOString(),
      };
    } catch (err) {
      return {
        service: this.name,
        status: "error",
        details: { error: err instanceof Error ? err.message : String(err) },
        timestamp: new Date().toISOString(),
      };
    }
  }

  async backup(targetDir?: string): Promise<BackupResult> {
    const start = Date.now();
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const destDir = targetDir
      ? path.join(targetDir, this.name)
      : path.join(this.config.logseq.dataDir, "backups", timestamp);

    try {
      const files = await this.storage.backup(destDir);
      return {
        service: this.name,
        ok: true,
        backupDir: destDir,
        files,
        durationMs: Date.now() - start,
      };
    } catch (err) {
      return {
        service: this.name,
        ok: false,
        backupDir: destDir,
        durationMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async handleHttp(req: Request, res: Response): Promise<void> {
    const ctx = req.syncContext;
    if (!ctx) {
      sendError(res, 400, "Missing service context", "MISSING_CONTEXT");
      return;
    }

    const subPath = stripApiPrefix(ctx.subPath);
    const method = req.method.toUpperCase();

    // Unauthenticated health endpoints
    if (
      method === "GET" &&
      (subPath === "/health" || (subPath === "/" && ctx.query.get("action") === "health"))
    ) {
      const health = this.healthCheck();
      sendJson(res, health.status === "error" ? 503 : 200, {
        ok: health.status !== "error",
        ...health,
      });
      return;
    }

    // Service root info
    if (method === "GET" && subPath === "/") {
      sendJson(res, 200, {
        ok: true,
        service: this.name,
        protocol: "logseq-db-sync",
        authMode: this.config.logseq.authMode,
        endpoints: {
          health: "/type?service=logseq&action=health",
          graphs: "/type/graphs?service=logseq",
          assets: "/type/assets?service=logseq",
          ws: "/type?service=logseq",
        },
      });
      return;
    }

    // Admin backup endpoint inside Logseq namespace (`x-db-sync-admin-token`)
    if (method === "POST" && subPath === "/admin/backup") {
      if (!this.auth.isAdminRequest(req)) {
        sendError(res, 401, "Admin token required", "UNAUTHORIZED");
        return;
      }
      const result = await this.backup();
      sendJson(res, result.ok ? 200 : 500, result);
      return;
    }

    // Authenticate all graph/transaction/asset operations
    const user = await this.auth.authenticateRequest(req, ctx.query);

    // Graph routes: /graphs, /graphs/:graphId, /graphs/:graphId/txs, /graphs/:graphId/tx/batch
    if (subPath === "/graphs" && method === "GET") {
      const graphs = this.storage.listGraphs(user.userId, user.isAdmin);
      sendJson(res, 200, { ok: true, graphs });
      return;
    }

    if (subPath === "/graphs" && method === "POST") {
      const body = await readJsonBody<{
        id?: string;
        graphId?: string;
        name?: string;
        schemaVersion?: number;
        metadata?: Record<string, unknown>;
      }>(req);
      const id = (body.id || body.graphId || "").trim();
      if (!id) {
        throw new HttpError(400, "Missing graph 'id'", "MISSING_GRAPH_ID");
      }
      const graph = this.storage.ensureGraph({
        id,
        ownerId: user.userId,
        name: body.name,
        schemaVersion: body.schemaVersion,
        metadata: body.metadata ?? null,
      });
      sendJson(res, 201, { ok: true, graph });
      return;
    }

    const graphTxMatch = subPath.match(/^\/graphs\/([^/]+)\/(txs|tx\/batch|tx\/pull)$/);
    if (graphTxMatch) {
      const graphId = decodeURIComponent(graphTxMatch[1]);
      const action = graphTxMatch[2];
      const graph = this.storage.getGraph(graphId);
      if (!graph) {
        throw new HttpError(404, `Graph '${graphId}' not found`, "GRAPH_NOT_FOUND");
      }
      if (!user.isAdmin && graph.ownerId !== user.userId) {
        throw new HttpError(403, "Forbidden", "FORBIDDEN");
      }

      if (method === "GET" || action === "tx/pull") {
        const sinceRaw = ctx.query.get("since") ?? ctx.query.get("afterTx") ?? "0";
        const afterTx = Math.max(0, Number.parseInt(sinceRaw, 10) || 0);
        const limit = Number.parseInt(ctx.query.get("limit") || "500", 10) || 500;
        const result = this.storage.pullTransactions(graphId, afterTx, limit);
        sendJson(res, 200, { ok: true, graphId, ...result });
        return;
      }

      if (method === "POST") {
        const body = await readJsonBody<{
          clientId?: string;
          ops?: unknown;
          txs?: unknown;
          payload?: unknown;
        }>(req, 10 * 1024 * 1024);
        const payload = body.txs ?? body.ops ?? body.payload ?? body;
        const appended = this.storage.appendTransaction({
          graphId,
          authorId: user.userId,
          clientId: body.clientId ?? null,
          payload,
        });
        this.broadcastTx(graphId, appended.headTx, appended.tx);
        sendJson(res, 200, { ok: true, graphId, ...appended });
        return;
      }
    }

    const graphAssetsPrepareMatch = subPath.match(/^\/graphs\/([^/]+)\/assets$/);
    if (graphAssetsPrepareMatch && method === "POST") {
      const graphId = decodeURIComponent(graphAssetsPrepareMatch[1]);
      await this.handleAssetAction(req, res, ctx, user, graphId);
      return;
    }

    if (subPath === "/assets" && method === "POST") {
      await this.handleAssetAction(req, res, ctx, user);
      return;
    }

    const graphAssetItemMatch = subPath.match(/^\/graphs\/([^/]+)\/assets\/(.+)$/);
    if (graphAssetItemMatch) {
      const graphId = decodeURIComponent(graphAssetItemMatch[1]);
      const keyTail = decodeURIComponent(graphAssetItemMatch[2]);
      const assetKey = keyTail.startsWith(`${graphId}/`) ? keyTail : `${graphId}/${keyTail}`;
      await this.handleAssetBinary(req, res, user, assetKey, graphId);
      return;
    }

    const directAssetMatch = subPath.match(/^\/assets\/(.+)$/);
    if (directAssetMatch) {
      const assetKey = decodeURIComponent(directAssetMatch[1]);
      const firstSlash = assetKey.indexOf("/");
      const inferredGraphId = firstSlash !== -1 ? assetKey.slice(0, firstSlash) : undefined;
      await this.handleAssetBinary(req, res, user, assetKey, inferredGraphId);
      return;
    }

    const singleGraphMatch = subPath.match(/^\/graphs\/([^/]+)$/);
    if (singleGraphMatch) {
      const graphId = decodeURIComponent(singleGraphMatch[1]);
      const graph = this.storage.getGraph(graphId);
      if (!graph) {
        throw new HttpError(404, `Graph '${graphId}' not found`, "GRAPH_NOT_FOUND");
      }
      if (!user.isAdmin && graph.ownerId !== user.userId) {
        throw new HttpError(403, "Forbidden", "FORBIDDEN");
      }

      if (method === "GET") {
        sendJson(res, 200, { ok: true, graph });
        return;
      }
      if (method === "DELETE") {
        this.storage.deleteGraph(graphId);
        sendJson(res, 200, { ok: true, deleted: graphId });
        return;
      }
    }

    sendError(res, 404, `Logseq route not found: ${method} ${subPath}`, "NOT_FOUND");
  }

  private async handleAssetAction(
    req: Request,
    res: Response,
    _ctx: ServiceContext,
    user: AuthenticatedUser,
    routeGraphId?: string
  ): Promise<void> {
    const body = await readJsonBody<{
      action?: string;
      graphId?: string;
      graph_id?: string;
      assetKey?: string;
      key?: string;
      filename?: string;
      contentType?: string;
      content_type?: string;
      size?: number;
      checksum?: string;
      sha256?: string;
    }>(req);

    const action = (body.action || "").trim().toLowerCase();
    const graphId = (routeGraphId || body.graphId || body.graph_id || "").trim();

    if (action === "prepare") {
      if (!graphId) {
        throw new HttpError(400, "Missing 'graphId' for asset prepare", "MISSING_GRAPH_ID");
      }
      const size = Number(body.size ?? 0);
      if (size > this.config.logseq.maxAssetBytes) {
        throw new HttpError(
          413,
          `Asset exceeds max allowed size (${this.config.logseq.maxAssetBytes} bytes)`,
          "PAYLOAD_TOO_LARGE"
        );
      }
      const checksumSha256 = (body.checksum || body.sha256 || "any").trim();
      this.storage.ensureGraph({ id: graphId, ownerId: user.userId });
      const asset = this.storage.prepareAsset({
        assetKey: body.assetKey || body.key,
        graphId,
        ownerId: user.userId,
        filename: body.filename ?? null,
        contentType: body.contentType || body.content_type || "application/octet-stream",
        size,
        checksumSha256,
      });

      const uploadUrl = `${this.config.baseUrl}/type/assets/${encodeURIComponent(asset.assetKey)}?service=logseq`;
      sendJson(res, 200, {
        ok: true,
        action: "prepare",
        assetKey: asset.assetKey,
        uploadUrl,
        method: "PUT",
        headers: {
          "content-type": asset.contentType || "application/octet-stream",
          "x-amz-meta-checksum": asset.checksumSha256,
          "x-amz-meta-size": String(asset.size),
        },
      });
      return;
    }

    if (action === "complete") {
      const assetKey = (body.assetKey || body.key || "").trim();
      if (!assetKey) {
        throw new HttpError(400, "Missing 'assetKey' for asset complete", "MISSING_ASSET_KEY");
      }
      const asset = await this.storage.completeAsset(assetKey, user.userId, user.isAdmin);
      sendJson(res, 200, { ok: true, action: "complete", asset });
      return;
    }

    throw new HttpError(
      400,
      "Unsupported asset action (expected 'prepare' or 'complete')",
      "INVALID_ACTION"
    );
  }

  private async handleAssetBinary(
    req: Request,
    res: Response,
    user: AuthenticatedUser,
    assetKey: string,
    graphId?: string
  ): Promise<void> {
    const method = req.method.toUpperCase();

    if (method === "PUT" || method === "POST") {
      const body = await readRawBody(req, this.config.logseq.maxAssetBytes);
      const expectedChecksumHeader = req.headers["x-amz-meta-checksum"];
      const expectedSha256 =
        typeof expectedChecksumHeader === "string" && expectedChecksumHeader !== "any"
          ? expectedChecksumHeader.trim()
          : undefined;
      const contentType =
        typeof req.headers["content-type"] === "string"
          ? req.headers["content-type"]
          : "application/octet-stream";
      const ifMatch = typeof req.headers["if-match"] === "string" ? req.headers["if-match"] : undefined;
      const ifNoneMatch =
        typeof req.headers["if-none-match"] === "string" ? req.headers["if-none-match"] : undefined;

      const asset = await this.storage.writeAssetBinary(assetKey, user.userId, body, {
        graphId,
        contentType,
        expectedSha256,
        ifMatch,
        ifNoneMatch,
        isAdmin: user.isAdmin,
      });

      res.setHeader("ETag", `"${asset.checksumSha256}"`);
      sendJson(res, 200, { ok: true, asset });
      return;
    }

    if (method === "GET") {
      const asset = this.storage.getAsset(assetKey);
      if (!asset) {
        throw new HttpError(404, `Asset '${assetKey}' not found`, "ASSET_NOT_FOUND");
      }
      if (!user.isAdmin && asset.ownerId !== user.userId) {
        throw new HttpError(403, "Forbidden", "FORBIDDEN");
      }
      const diskPath = this.storage.resolveAssetDiskPath(asset.storagePath);
      if (!fs.existsSync(diskPath)) {
        throw new HttpError(404, "Asset binary file missing on disk", "ASSET_NOT_FOUND");
      }
      res.setHeader("Content-Type", asset.contentType || "application/octet-stream");
      res.setHeader("Content-Length", String(asset.size));
      res.setHeader("ETag", `"${asset.checksumSha256}"`);
      fs.createReadStream(diskPath).pipe(res);
      return;
    }

    if (method === "DELETE") {
      const deleted = await this.storage.deleteAsset(assetKey, user.userId, user.isAdmin);
      if (!deleted) {
        throw new HttpError(404, `Asset '${assetKey}' not found`, "ASSET_NOT_FOUND");
      }
      sendJson(res, 200, { ok: true, deleted: assetKey });
      return;
    }

    sendError(res, 405, `Method ${method} not allowed on asset`, "METHOD_NOT_ALLOWED");
  }

  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const ctx = (req as GatewayIncomingMessage).syncContext;
    if (!ctx) {
      socket.destroy();
      return;
    }

    const subPath = stripApiPrefix(ctx.subPath);
    const token = this.auth.extractToken(req, ctx.query);
    let initialUser: AuthenticatedUser | null = null;

    if (token || this.config.logseq.allowAnonymous) {
      try {
        initialUser = await this.auth.authenticateRequest(req, ctx.query);
      } catch (err) {
        const msg = err instanceof HttpError ? err.message : "Unauthorized";
        socket.write(`HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${msg}`);
        socket.destroy();
        return;
      }
    }

    const wsPathGraphMatch = subPath.match(/^\/ws\/([^/]+)$/) || subPath.match(/^\/graphs\/([^/]+)\/ws$/);
    const initialGraphId =
      wsPathGraphMatch?.[1]
        ? decodeURIComponent(wsPathGraphMatch[1])
        : ctx.query.get("graphId") || ctx.query.get("graph_id") || null;

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit("connection", ws, req, {
        user: initialUser,
        graphId: initialGraphId,
        clientId: ctx.query.get("clientId") || ctx.query.get("client_id") || null,
      });
    });
  }

  private setupWebSocketServer(): void {
    this.wss.on(
      "connection",
      (
        ws: WebSocket,
        _req: IncomingMessage,
        initial: { user: AuthenticatedUser | null; graphId: string | null; clientId: string | null }
      ) => {
        const session: WsSession = {
          ws,
          user: initial.user,
          graphId: initial.graphId,
          clientId: initial.clientId,
        };

        if (session.user && session.graphId) {
          try {
            this.storage.ensureGraph({ id: session.graphId, ownerId: session.user.userId });
            this.subscribeSession(session.graphId, session);
          } catch (err) {
            sendWsJson(ws, {
              type: "error",
              error: err instanceof Error ? err.message : "Failed to join graph",
            });
            ws.close(1008, "Forbidden");
            return;
          }
        }

        ws.on("message", (raw) => {
          void this.handleWsMessage(session, raw.toString("utf8")).catch((err) => {
            const message = err instanceof Error ? err.message : "WebSocket message error";
            const code = err instanceof HttpError ? err.code : "WS_ERROR";
            this.logger.warn("logseq_ws_message_error", { error: message, code });
            sendWsJson(ws, { type: "error", code, error: message });
          });
        });

        ws.on("close", () => {
          this.unsubscribeSession(session);
        });
      }
    );
  }

  private async handleWsMessage(session: WsSession, rawText: string): Promise<void> {
    let msg: WsIncomingPayload;
    try {
      msg = JSON.parse(rawText) as WsIncomingPayload;
    } catch {
      sendWsJson(session.ws, { type: "error", code: "INVALID_JSON", error: "Invalid JSON frame" });
      return;
    }

    const type = msg.type || "";

    if (type === "ping") {
      sendWsJson(session.ws, { type: "pong", requestId: msg.requestId, ts: Date.now() });
      return;
    }

    if (type === "auth") {
      const user = await this.auth.authenticateToken(msg.token || null);
      session.user = user;
      if (msg.clientId || msg.client_id) {
        session.clientId = msg.clientId || msg.client_id || null;
      }
      const targetGraph = msg.graphId || msg.graph_id || session.graphId;
      if (targetGraph) {
        this.storage.ensureGraph({ id: targetGraph, ownerId: user.userId });
        this.subscribeSession(targetGraph, session);
      }
      sendWsJson(session.ws, {
        type: "auth/ok",
        requestId: msg.requestId,
        userId: user.userId,
        graphId: session.graphId,
      });
      return;
    }

    if (!session.user) {
      throw new HttpError(401, "WebSocket session is not authenticated", "UNAUTHORIZED");
    }

    const graphId = msg.graphId || msg.graph_id || session.graphId;

    if (type === "join" || type === "subscribe") {
      if (!graphId) {
        throw new HttpError(400, "Missing graphId", "MISSING_GRAPH_ID");
      }
      const graph = this.storage.ensureGraph({
        id: graphId,
        ownerId: session.user.userId,
        name: msg.name,
      });
      this.subscribeSession(graphId, session);
      sendWsJson(session.ws, {
        type: "join/ok",
        requestId: msg.requestId,
        graphId,
        headTx: graph.headTx,
      });
      return;
    }

    if (type === "pull") {
      if (!graphId) {
        throw new HttpError(400, "Missing graphId for pull", "MISSING_GRAPH_ID");
      }
      const graph = this.storage.ensureGraph({ id: graphId, ownerId: session.user.userId });
      if (!session.user.isAdmin && graph.ownerId !== session.user.userId) {
        throw new HttpError(403, "Forbidden", "FORBIDDEN");
      }
      this.subscribeSession(graphId, session);
      const afterTx = Math.max(0, Number(msg.afterTx ?? msg.sinceTx ?? msg.since ?? msg.tx ?? 0) || 0);
      const result = this.storage.pullTransactions(graphId, afterTx, msg.limit ?? 500);
      sendWsJson(session.ws, {
        type: "pull/ok",
        requestId: msg.requestId,
        graphId,
        headTx: result.headTx,
        txs: result.txs,
      });
      return;
    }

    if (type === "tx/batch" || type === "tx") {
      if (!graphId) {
        throw new HttpError(400, "Missing graphId for tx/batch", "MISSING_GRAPH_ID");
      }
      const graph = this.storage.ensureGraph({ id: graphId, ownerId: session.user.userId });
      if (!session.user.isAdmin && graph.ownerId !== session.user.userId) {
        throw new HttpError(403, "Forbidden", "FORBIDDEN");
      }
      this.subscribeSession(graphId, session);
      const payload = msg.txs ?? msg.ops ?? msg.payload;
      if (payload === undefined) {
        throw new HttpError(400, "Missing txs/ops/payload in tx/batch", "MISSING_PAYLOAD");
      }
      const appended = this.storage.appendTransaction({
        graphId,
        authorId: session.user.userId,
        clientId: msg.clientId || msg.client_id || session.clientId,
        payload,
      });

      sendWsJson(session.ws, {
        type: "tx/ok",
        requestId: msg.requestId,
        graphId,
        headTx: appended.headTx,
        txId: appended.tx.txId,
        tx: appended.tx,
      });

      this.broadcastTx(graphId, appended.headTx, appended.tx, session.ws);
      return;
    }

    sendWsJson(session.ws, {
      type: "error",
      requestId: msg.requestId,
      code: "UNSUPPORTED_MESSAGE",
      error: `Unsupported WebSocket message type '${type}'`,
    });
  }

  private subscribeSession(graphId: string, session: WsSession): void {
    if (session.graphId && session.graphId !== graphId) {
      this.unsubscribeSession(session);
    }
    session.graphId = graphId;
    let set = this.graphSubscribers.get(graphId);
    if (!set) {
      set = new Set<WsSession>();
      this.graphSubscribers.set(graphId, set);
    }
    set.add(session);
  }

  private unsubscribeSession(session: WsSession): void {
    if (!session.graphId) return;
    const set = this.graphSubscribers.get(session.graphId);
    if (set) {
      set.delete(session);
      if (set.size === 0) {
        this.graphSubscribers.delete(session.graphId);
      }
    }
    session.graphId = null;
  }

  private broadcastTx(
    graphId: string,
    headTx: number,
    tx: TransactionRecord,
    excludeWs?: WebSocket
  ): void {
    const subscribers = this.graphSubscribers.get(graphId);
    if (!subscribers || subscribers.size === 0) return;

    const frame = JSON.stringify({
      type: "tx/batch",
      graphId,
      headTx,
      txId: tx.txId,
      tx,
    });

    for (const sub of subscribers) {
      if (excludeWs && sub.ws === excludeWs) continue;
      if (sub.ws.readyState === WebSocket.OPEN) {
        sub.ws.send(frame);
      }
    }
  }
}
