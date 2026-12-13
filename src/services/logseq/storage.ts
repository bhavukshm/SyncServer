import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3";
import { HttpError } from "../../core/http-utils.js";

export interface GraphRecord {
  id: string;
  ownerId: string;
  name: string;
  headTx: number;
  schemaVersion: number;
  metadata: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
}

export interface TransactionRecord {
  id: number;
  graphId: string;
  txId: number;
  clientId: string | null;
  authorId: string;
  payload: unknown;
  createdAt: number;
}

export interface AssetRecord {
  assetKey: string;
  graphId: string;
  ownerId: string;
  filename: string | null;
  contentType: string | null;
  size: number;
  checksumSha256: string;
  status: "pending" | "complete";
  storagePath: string;
  createdAt: number;
  updatedAt: number;
}

interface RawGraphRow {
  id: string;
  owner_id: string;
  name: string;
  head_tx: number;
  schema_version: number;
  metadata: string | null;
  created_at: number;
  updated_at: number;
}

interface RawTxRow {
  id: number;
  graph_id: string;
  tx_id: number;
  client_id: string | null;
  author_id: string;
  payload: string;
  created_at: number;
}

interface RawAssetRow {
  asset_key: string;
  graph_id: string;
  owner_id: string;
  filename: string | null;
  content_type: string | null;
  size: number;
  checksum_sha256: string;
  status: "pending" | "complete";
  storage_path: string;
  created_at: number;
  updated_at: number;
}

function sanitizeKeySegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new HttpError(400, "Invalid identifier", "INVALID_IDENTIFIER");
  }
  return cleaned;
}

export class LogseqStorage {
  private db!: Database.Database;

  constructor(
    private readonly dbPath: string,
    private readonly assetsDir: string
  ) {}

  async init(): Promise<void> {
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
        schema_version INTEGER NOT NULL DEFAULT 1,
        metadata TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_graphs_owner ON graphs(owner_id);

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

      CREATE INDEX IF NOT EXISTS idx_assets_graph ON assets(graph_id);
    `);
  }

  close(): void {
    if (this.db && this.db.open) {
      this.db.close();
    }
  }

  getStats(): { graphCount: number; txCount: number; assetCount: number } {
    const g = this.db.prepare("SELECT COUNT(*) AS cnt FROM graphs").get() as { cnt: number };
    const t = this.db.prepare("SELECT COUNT(*) AS cnt FROM transactions").get() as { cnt: number };
    const a = this.db.prepare("SELECT COUNT(*) AS cnt FROM assets").get() as { cnt: number };
    return { graphCount: g.cnt, txCount: t.cnt, assetCount: a.cnt };
  }

  listGraphs(ownerId: string, isAdmin = false): GraphRecord[] {
    const rows = isAdmin
      ? (this.db.prepare("SELECT * FROM graphs ORDER BY updated_at DESC").all() as RawGraphRow[])
      : (this.db
          .prepare("SELECT * FROM graphs WHERE owner_id = ? ORDER BY updated_at DESC")
          .all(ownerId) as RawGraphRow[]);
    return rows.map((r) => this.mapGraph(r));
  }

  getGraph(graphId: string): GraphRecord | null {
    const row = this.db
      .prepare("SELECT * FROM graphs WHERE id = ?")
      .get(graphId) as RawGraphRow | undefined;
    return row ? this.mapGraph(row) : null;
  }

  ensureGraph(input: {
    id: string;
    ownerId: string;
    name?: string;
    schemaVersion?: number;
    metadata?: Record<string, unknown> | null;
  }): GraphRecord {
    const existing = this.getGraph(input.id);
    if (existing) {
      if (existing.ownerId !== input.ownerId) {
        throw new HttpError(403, "Graph belongs to another user", "FORBIDDEN");
      }
      return existing;
    }

    const now = Date.now();
    const name = input.name || input.id;
    const schemaVersion = input.schemaVersion ?? 1;
    const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null;

    this.db
      .prepare(
        `INSERT INTO graphs (id, owner_id, name, head_tx, schema_version, metadata, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?, ?, ?)`
      )
      .run(input.id, input.ownerId, name, schemaVersion, metadataJson, now, now);

    return this.getGraph(input.id)!;
  }

  deleteGraph(graphId: string): boolean {
    const info = this.db.prepare("DELETE FROM graphs WHERE id = ?").run(graphId);
    const graphAssetDir = path.join(this.assetsDir, sanitizeKeySegment(graphId));
    if (fs.existsSync(graphAssetDir)) {
      fs.rmSync(graphAssetDir, { recursive: true, force: true });
    }
    return info.changes > 0;
  }

  pullTransactions(
    graphId: string,
    afterTx = 0,
    limit = 500
  ): { headTx: number; txs: TransactionRecord[] } {
    const graph = this.getGraph(graphId);
    if (!graph) {
      throw new HttpError(404, `Graph '${graphId}' not found`, "GRAPH_NOT_FOUND");
    }
    const clampedLimit = Math.max(1, Math.min(limit, 5000));
    const rows = this.db
      .prepare(
        `SELECT * FROM transactions
         WHERE graph_id = ? AND tx_id > ?
         ORDER BY tx_id ASC
         LIMIT ?`
      )
      .all(graphId, afterTx, clampedLimit) as RawTxRow[];

    return {
      headTx: graph.headTx,
      txs: rows.map((r) => this.mapTx(r)),
    };
  }

  appendTransaction(input: {
    graphId: string;
    authorId: string;
    clientId?: string | null;
    payload: unknown;
  }): { headTx: number; tx: TransactionRecord } {
    const txFn = this.db.transaction(() => {
      const graph = this.getGraph(input.graphId);
      if (!graph) {
        throw new HttpError(404, `Graph '${input.graphId}' not found`, "GRAPH_NOT_FOUND");
      }
      const nextTx = graph.headTx + 1;
      const now = Date.now();
      const serialized = JSON.stringify(input.payload);

      const result = this.db
        .prepare(
          `INSERT INTO transactions (graph_id, tx_id, client_id, author_id, payload, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(input.graphId, nextTx, input.clientId ?? null, input.authorId, serialized, now);

      this.db
        .prepare("UPDATE graphs SET head_tx = ?, updated_at = ? WHERE id = ?")
        .run(nextTx, now, input.graphId);

      return {
        headTx: nextTx,
        tx: {
          id: Number(result.lastInsertRowid),
          graphId: input.graphId,
          txId: nextTx,
          clientId: input.clientId ?? null,
          authorId: input.authorId,
          payload: input.payload,
          createdAt: now,
        },
      };
    });

    return txFn();
  }

  prepareAsset(input: {
    assetKey?: string;
    graphId: string;
    ownerId: string;
    filename?: string | null;
    contentType?: string | null;
    size: number;
    checksumSha256: string;
  }): AssetRecord {
    const graph = this.getGraph(input.graphId);
    if (!graph) {
      throw new HttpError(404, `Graph '${input.graphId}' not found`, "GRAPH_NOT_FOUND");
    }
    if (graph.ownerId !== input.ownerId) {
      throw new HttpError(403, "Forbidden", "FORBIDDEN");
    }

    const safeGraph = sanitizeKeySegment(input.graphId);
    const safeAssetId = sanitizeKeySegment(
      input.assetKey || input.checksumSha256 || crypto.randomUUID()
    );
    const assetKey = input.assetKey
      ? input.assetKey.replace(/^\/+/, "")
      : `${safeGraph}/${safeAssetId}`;
    const relStoragePath = path.join(safeGraph, safeAssetId);
    const now = Date.now();

    const existing = this.getAsset(assetKey);
    if (existing) {
      this.db
        .prepare(
          `UPDATE assets
           SET filename = ?, content_type = ?, size = ?, checksum_sha256 = ?, status = 'pending', updated_at = ?
           WHERE asset_key = ?`
        )
        .run(
          input.filename ?? existing.filename,
          input.contentType ?? existing.contentType,
          input.size,
          input.checksumSha256,
          now,
          assetKey
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO assets (
             asset_key, graph_id, owner_id, filename, content_type, size,
             checksum_sha256, status, storage_path, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
        )
        .run(
          assetKey,
          input.graphId,
          input.ownerId,
          input.filename ?? null,
          input.contentType ?? null,
          input.size,
          input.checksumSha256,
          relStoragePath,
          now,
          now
        );
    }

    return this.getAsset(assetKey)!;
  }

  getAsset(assetKey: string): AssetRecord | null {
    const row = this.db
      .prepare("SELECT * FROM assets WHERE asset_key = ?")
      .get(assetKey) as RawAssetRow | undefined;
    return row ? this.mapAsset(row) : null;
  }

  resolveAssetDiskPath(storagePath: string): string {
    const resolved = path.resolve(this.assetsDir, storagePath);
    const base = path.resolve(this.assetsDir);
    if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`)) {
      throw new HttpError(400, "Invalid asset storage path", "INVALID_PATH");
    }
    return resolved;
  }

  async writeAssetBinary(
    assetKey: string,
    ownerId: string,
    body: Buffer,
    options?: {
      graphId?: string;
      contentType?: string;
      expectedSha256?: string;
      ifMatch?: string;
      ifNoneMatch?: string;
      isAdmin?: boolean;
    }
  ): Promise<AssetRecord> {
    const actualSha256 = crypto.createHash("sha256").update(body).digest("hex");
    if (options?.expectedSha256 && options.expectedSha256.toLowerCase() !== actualSha256) {
      throw new HttpError(
        400,
        `SHA-256 checksum mismatch: expected ${options.expectedSha256}, got ${actualSha256}`,
        "CHECKSUM_MISMATCH"
      );
    }

    let asset = this.getAsset(assetKey);
    if (!asset) {
      if (!options?.graphId) {
        throw new HttpError(404, `Asset '${assetKey}' not found (prepare first)`, "ASSET_NOT_FOUND");
      }
      this.ensureGraph({ id: options.graphId, ownerId });
      asset = this.prepareAsset({
        assetKey,
        graphId: options.graphId,
        ownerId,
        contentType: options.contentType ?? "application/octet-stream",
        size: body.length,
        checksumSha256: actualSha256,
      });
    } else if (!options?.isAdmin && asset.ownerId !== ownerId) {
      throw new HttpError(403, "Forbidden", "FORBIDDEN");
    }

    if (options?.ifNoneMatch === "*" && asset.status === "complete") {
      throw new HttpError(412, "Asset already exists (If-None-Match: *)", "PRECONDITION_FAILED");
    }
    if (options?.ifMatch && options.ifMatch !== "*" && options.ifMatch.replace(/"/g, "") !== asset.checksumSha256) {
      throw new HttpError(412, "ETag mismatch (If-Match)", "PRECONDITION_FAILED");
    }

    if (asset.checksumSha256 && asset.checksumSha256 !== "any" && asset.checksumSha256.toLowerCase() !== actualSha256) {
      throw new HttpError(
        400,
        `SHA-256 checksum mismatch against prepared metadata`,
        "CHECKSUM_MISMATCH"
      );
    }

    const diskPath = this.resolveAssetDiskPath(asset.storagePath);
    await fsp.mkdir(path.dirname(diskPath), { recursive: true });
    const tmpPath = `${diskPath}.${crypto.randomUUID()}.tmp`;
    await fsp.writeFile(tmpPath, body);
    await fsp.rename(tmpPath, diskPath);

    const now = Date.now();
    this.db
      .prepare(
        `UPDATE assets
         SET size = ?, checksum_sha256 = ?, content_type = COALESCE(?, content_type),
             status = 'complete', updated_at = ?
         WHERE asset_key = ?`
      )
      .run(body.length, actualSha256, options?.contentType ?? null, now, assetKey);

    return this.getAsset(assetKey)!;
  }

  async completeAsset(assetKey: string, ownerId: string, isAdmin = false): Promise<AssetRecord> {
    const asset = this.getAsset(assetKey);
    if (!asset) {
      throw new HttpError(404, `Asset '${assetKey}' not found`, "ASSET_NOT_FOUND");
    }
    if (!isAdmin && asset.ownerId !== ownerId) {
      throw new HttpError(403, "Forbidden", "FORBIDDEN");
    }
    const diskPath = this.resolveAssetDiskPath(asset.storagePath);
    if (!fs.existsSync(diskPath)) {
      throw new HttpError(400, "Asset binary has not been uploaded yet", "ASSET_MISSING_BINARY");
    }
    const stat = await fsp.stat(diskPath);
    const now = Date.now();
    this.db
      .prepare("UPDATE assets SET size = ?, status = 'complete', updated_at = ? WHERE asset_key = ?")
      .run(stat.size, now, assetKey);

    return this.getAsset(assetKey)!;
  }

  async deleteAsset(assetKey: string, ownerId: string, isAdmin = false): Promise<boolean> {
    const asset = this.getAsset(assetKey);
    if (!asset) return false;
    if (!isAdmin && asset.ownerId !== ownerId) {
      throw new HttpError(403, "Forbidden", "FORBIDDEN");
    }
    const diskPath = this.resolveAssetDiskPath(asset.storagePath);
    if (fs.existsSync(diskPath)) {
      await fsp.rm(diskPath, { force: true });
    }
    this.db.prepare("DELETE FROM assets WHERE asset_key = ?").run(assetKey);
    return true;
  }

  async backup(destDir: string): Promise<string[]> {
    await fsp.mkdir(destDir, { recursive: true });
    const dbBackupPath = path.join(destDir, "db.sqlite");
    await this.db.backup(dbBackupPath);

    const assetsBackupDir = path.join(destDir, "assets");
    await fsp.mkdir(assetsBackupDir, { recursive: true });
    if (fs.existsSync(this.assetsDir)) {
      await fsp.cp(this.assetsDir, assetsBackupDir, { recursive: true, force: true });
    }
    return [dbBackupPath, assetsBackupDir];
  }

  private mapGraph(row: RawGraphRow): GraphRecord {
    return {
      id: row.id,
      ownerId: row.owner_id,
      name: row.name,
      headTx: row.head_tx,
      schemaVersion: row.schema_version,
      metadata: row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapTx(row: RawTxRow): TransactionRecord {
    return {
      id: row.id,
      graphId: row.graph_id,
      txId: row.tx_id,
      clientId: row.client_id,
      authorId: row.author_id,
      payload: JSON.parse(row.payload),
      createdAt: row.created_at,
    };
  }

  private mapAsset(row: RawAssetRow): AssetRecord {
    return {
      assetKey: row.asset_key,
      graphId: row.graph_id,
      ownerId: row.owner_id,
      filename: row.filename,
      contentType: row.content_type,
      size: row.size,
      checksumSha256: row.checksum_sha256,
      status: row.status,
      storagePath: row.storage_path,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
