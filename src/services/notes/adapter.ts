import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import type { Request, Response } from "express";
import { WebSocket, WebSocketServer } from "ws";
import {
  extractBearerToken,
  HttpError,
  readJsonBody,
  sendError,
  sendJson,
  timingSafeEqualStr,
} from "../../core/http-utils.js";
import type { Logger } from "../../core/logger.js";
import type {
  BackupResult,
  GatewayConfig,
  GatewayIncomingMessage,
  HealthStatus,
  ServiceAdapter,
} from "../../core/types.js";
import { NotesStorage, type NoteFormat, type NoteRecord } from "./storage.js";

function parseExpectedRevision(req: Request, bodyRevision?: unknown): number | undefined {
  if (typeof bodyRevision === "number" && Number.isInteger(bodyRevision)) {
    return bodyRevision;
  }
  const ifMatch = req.headers["if-match"];
  if (typeof ifMatch === "string") {
    const cleaned = ifMatch.replace(/["'W/]/g, "").trim();
    const parsed = Number.parseInt(cleaned, 10);
    if (Number.isInteger(parsed)) return parsed;
  }
  const queryRev = req.syncContext?.query.get("expectedRevision");
  if (queryRev) {
    const parsed = Number.parseInt(queryRev, 10);
    if (Number.isInteger(parsed)) return parsed;
  }
  return undefined;
}

export class NotesAdapter implements ServiceAdapter {
  readonly name = "notes";
  private readonly storage: NotesStorage;
  private readonly wss: WebSocketServer;

  constructor(
    private readonly config: GatewayConfig,
    private readonly logger: Logger
  ) {
    this.storage = new NotesStorage(config.notes.dbPath);
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("connection", (ws: WebSocket) => {
      ws.on("message", (raw) => {
        try {
          const parsed = JSON.parse(raw.toString("utf8")) as { type?: string };
          if (parsed.type === "ping") {
            ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
          }
        } catch {
          // Ignore malformed keepalive frames
        }
      });
    });
  }

  async init(): Promise<void> {
    await this.storage.init();
    this.logger.info("Notes sync adapter initialized", {
      dbPath: this.config.notes.dbPath,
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
      : path.join(this.config.notes.dataDir, "backups", timestamp);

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

  private authenticate(req: IncomingMessage, query?: URLSearchParams): string {
    const token = extractBearerToken(req) || query?.get("token")?.trim() || null;

    if (token && this.config.adminToken && timingSafeEqualStr(token, this.config.adminToken)) {
      return this.config.notes.defaultUserId || "local-user";
    }

    if (this.config.notes.apiToken) {
      if (!token || !timingSafeEqualStr(token, this.config.notes.apiToken)) {
        throw new HttpError(401, "Invalid or missing Bearer token for notes service", "UNAUTHORIZED");
      }
      return this.config.notes.defaultUserId || "local-user";
    }

    if (this.config.notes.allowAnonymous) {
      return this.config.notes.defaultUserId || "local-user";
    }

    throw new HttpError(
      401,
      "Notes authentication required (set NOTES_API_TOKEN or NOTES_ALLOW_ANONYMOUS=true)",
      "UNAUTHORIZED"
    );
  }

  async handleHttp(req: Request, res: Response): Promise<void> {
    const ctx = req.syncContext;
    if (!ctx) {
      sendError(res, 400, "Missing service context", "MISSING_CONTEXT");
      return;
    }

    const method = req.method.toUpperCase();
    const subPath = ctx.subPath;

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

    if (method === "GET" && subPath === "/") {
      sendJson(res, 200, {
        ok: true,
        service: this.name,
        protocol: "notes-kv-v1",
        endpoints: {
          health: "/type?service=notes&action=health",
          list: "/type/notes?service=notes",
          item: "/type/notes/:id?service=notes",
          sync: "/type/notes/sync?service=notes",
        },
      });
      return;
    }

    const ownerId = this.authenticate(req, ctx.query);

    // Batch sync endpoint: POST /notes/sync
    if (method === "POST" && subPath === "/notes/sync") {
      const body = await readJsonBody<{
        since?: number;
        changes?: Array<{
          id: string;
          title?: string;
          content?: string;
          format?: NoteFormat;
          tags?: string[];
          expectedRevision?: number;
          deleted?: boolean;
          clientUpdatedAt?: number;
        }>;
      }>(req, this.config.notes.maxContentBytes);

      const applied: NoteRecord[] = [];
      const conflicts: Array<{ id: string; current: NoteRecord | null }> = [];

      for (const change of body.changes ?? []) {
        if (!change.id) continue;
        if (change.deleted) {
          const del = this.storage.deleteNote(change.id, ownerId, change.expectedRevision);
          if (del.conflict) {
            conflicts.push({ id: change.id, current: del.note });
          } else if (del.note) {
            applied.push(del.note);
            this.broadcastEvent({ type: "note/deleted", note: del.note });
          }
        } else {
          const resUpsert = this.storage.upsertNote({
            id: change.id,
            ownerId,
            title: change.title,
            content: change.content ?? "",
            format: change.format,
            tags: change.tags,
            expectedRevision: change.expectedRevision,
            clientUpdatedAt: change.clientUpdatedAt,
          });
          if (resUpsert.conflict) {
            conflicts.push({ id: change.id, current: resUpsert.note });
          } else if (resUpsert.note) {
            applied.push(resUpsert.note);
            this.broadcastEvent({ type: "note/updated", note: resUpsert.note });
          }
        }
      }

      const since = typeof body.since === "number" ? body.since : undefined;
      const serverChanges = this.storage.listNotes({
        ownerId,
        sinceUpdatedAt: since,
        includeDeleted: since !== undefined,
      });

      sendJson(res, conflicts.length > 0 ? 207 : 200, {
        ok: conflicts.length === 0,
        serverTime: Date.now(),
        applied,
        conflicts,
        serverChanges,
      });
      return;
    }

    // List / create: /notes
    if (subPath === "/notes") {
      if (method === "GET") {
        const sinceRaw = ctx.query.get("since");
        const sinceRevRaw = ctx.query.get("sinceRevision");
        const prefix = ctx.query.get("prefix") || undefined;
        const includeDeleted = ctx.query.get("includeDeleted") === "true";
        const notes = this.storage.listNotes({
          ownerId,
          sinceUpdatedAt: sinceRaw ? Number.parseInt(sinceRaw, 10) : undefined,
          sinceRevision: sinceRevRaw ? Number.parseInt(sinceRevRaw, 10) : undefined,
          prefix,
          includeDeleted,
        });
        sendJson(res, 200, { ok: true, serverTime: Date.now(), notes });
        return;
      }

      if (method === "POST") {
        const body = await readJsonBody<{
          id?: string;
          title?: string;
          content?: string;
          format?: NoteFormat;
          tags?: string[];
          expectedRevision?: number;
          expectedUpdatedAt?: number;
          clientUpdatedAt?: number;
        }>(req, this.config.notes.maxContentBytes);
        const noteId = (body.id || crypto.randomUUID()).trim();
        await this.handleUpsert(req, res, ownerId, noteId, body);
        return;
      }
    }

    // Single note: /notes/:id
    const noteMatch = subPath.match(/^\/notes\/(.+)$/);
    if (noteMatch) {
      const noteId = decodeURIComponent(noteMatch[1]);

      if (method === "GET") {
        const note = this.storage.getNote(noteId);
        if (!note || note.deleted) {
          throw new HttpError(404, `Note '${noteId}' not found`, "NOT_FOUND");
        }
        if (note.ownerId !== ownerId) {
          throw new HttpError(403, "Forbidden", "FORBIDDEN");
        }
        res.setHeader("ETag", `"${note.revision}"`);
        sendJson(res, 200, { ok: true, note });
        return;
      }

      if (method === "PUT") {
        const body = await readJsonBody<{
          title?: string;
          content?: string;
          format?: NoteFormat;
          tags?: string[];
          expectedRevision?: number;
          expectedUpdatedAt?: number;
          clientUpdatedAt?: number;
        }>(req, this.config.notes.maxContentBytes);
        await this.handleUpsert(req, res, ownerId, noteId, body);
        return;
      }

      if (method === "DELETE") {
        const expectedRevision = parseExpectedRevision(req);
        const deleted = this.storage.deleteNote(noteId, ownerId, expectedRevision);
        if (!deleted.found) {
          throw new HttpError(404, `Note '${noteId}' not found`, "NOT_FOUND");
        }
        if (deleted.conflict) {
          sendJson(res, 409, {
            ok: false,
            code: "CONFLICT",
            error: "Revision conflict while deleting note",
            current: deleted.note,
          });
          return;
        }
        this.broadcastEvent({ type: "note/deleted", note: deleted.note! });
        sendJson(res, 200, { ok: true, note: deleted.note });
        return;
      }
    }

    sendError(res, 404, `Notes route not found: ${method} ${subPath}`, "NOT_FOUND");
  }

  private async handleUpsert(
    req: Request,
    res: Response,
    ownerId: string,
    noteId: string,
    body: {
      title?: string;
      content?: string;
      format?: NoteFormat;
      tags?: string[];
      expectedRevision?: number;
      expectedUpdatedAt?: number;
      clientUpdatedAt?: number;
    }
  ): Promise<void> {
    if (typeof body.content !== "string") {
      throw new HttpError(400, "Missing string 'content' field", "MISSING_CONTENT");
    }

    const expectedRevision = parseExpectedRevision(req, body.expectedRevision);
    const result = this.storage.upsertNote({
      id: noteId,
      ownerId,
      title: body.title,
      content: body.content,
      format: body.format,
      tags: body.tags,
      expectedRevision,
      expectedUpdatedAt: body.expectedUpdatedAt,
      clientUpdatedAt: body.clientUpdatedAt,
    });

    if (result.conflict) {
      sendJson(res, 409, {
        ok: false,
        code: "CONFLICT",
        error: "Note revision/timestamp conflict",
        current: result.note,
      });
      return;
    }

    const note = result.note!;
    res.setHeader("ETag", `"${note.revision}"`);
    this.broadcastEvent({ type: "note/updated", note });
    sendJson(res, result.created ? 201 : 200, { ok: true, note });
  }

  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const ctx = (req as GatewayIncomingMessage).syncContext;
    if (!ctx) {
      socket.destroy();
      return;
    }

    try {
      this.authenticate(req, ctx.query);
    } catch (err) {
      const msg = err instanceof HttpError ? err.message : "Unauthorized";
      socket.write(`HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${msg}`);
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit("connection", ws, req);
    });
  }

  private broadcastEvent(payload: { type: string; note: NoteRecord }): void {
    if (this.wss.clients.size === 0) return;
    const frame = JSON.stringify(payload);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(frame);
      }
    }
  }
}
