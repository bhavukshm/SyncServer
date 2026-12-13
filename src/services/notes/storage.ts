import fsp from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3";
import { HttpError } from "../../core/http-utils.js";

export type NoteFormat = "markdown" | "json" | "text";

export interface NoteRecord {
  id: string;
  ownerId: string;
  title: string;
  content: string;
  format: NoteFormat;
  tags: string[];
  revision: number;
  deleted: boolean;
  clientUpdatedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

interface RawNoteRow {
  id: string;
  owner_id: string;
  title: string;
  content: string;
  format: NoteFormat;
  tags: string;
  revision: number;
  deleted: number;
  client_updated_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface UpsertNoteInput {
  id: string;
  ownerId: string;
  title?: string;
  content: string;
  format?: NoteFormat;
  tags?: string[];
  expectedRevision?: number;
  expectedUpdatedAt?: number;
  clientUpdatedAt?: number;
}

export interface UpsertNoteResult {
  conflict: boolean;
  created: boolean;
  note: NoteRecord | null;
}

export class NotesStorage {
  private db!: Database.Database;

  constructor(private readonly dbPath: string) {}

  async init(): Promise<void> {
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
        client_updated_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_notes_owner_updated ON notes(owner_id, updated_at);
      CREATE INDEX IF NOT EXISTS idx_notes_owner_rev ON notes(owner_id, revision);
    `);
  }

  close(): void {
    if (this.db && this.db.open) {
      this.db.close();
    }
  }

  getStats(): { noteCount: number; activeNoteCount: number } {
    const total = this.db.prepare("SELECT COUNT(*) AS cnt FROM notes").get() as { cnt: number };
    const active = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM notes WHERE deleted = 0")
      .get() as { cnt: number };
    return { noteCount: total.cnt, activeNoteCount: active.cnt };
  }

  getNote(id: string): NoteRecord | null {
    const row = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id) as RawNoteRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  listNotes(options: {
    ownerId: string;
    sinceUpdatedAt?: number;
    sinceRevision?: number;
    prefix?: string;
    includeDeleted?: boolean;
    limit?: number;
  }): NoteRecord[] {
    const conditions: string[] = ["owner_id = ?"];
    const params: unknown[] = [options.ownerId];

    if (!options.includeDeleted) {
      conditions.push("deleted = 0");
    }
    if (options.sinceUpdatedAt !== undefined) {
      conditions.push("updated_at > ?");
      params.push(options.sinceUpdatedAt);
    }
    if (options.sinceRevision !== undefined) {
      conditions.push("revision > ?");
      params.push(options.sinceRevision);
    }
    if (options.prefix) {
      conditions.push("id LIKE ?");
      params.push(`${options.prefix}%`);
    }

    const limit = Math.max(1, Math.min(options.limit ?? 1000, 5000));
    params.push(limit);

    const sql = `SELECT * FROM notes WHERE ${conditions.join(" AND ")} ORDER BY updated_at ASC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params) as RawNoteRow[];
    return rows.map((r) => this.mapRow(r));
  }

  upsertNote(input: UpsertNoteInput): UpsertNoteResult {
    const run = this.db.transaction(() => {
      const existing = this.getNote(input.id);
      const now = Date.now();

      if (!existing) {
        if (input.expectedRevision !== undefined && input.expectedRevision > 0) {
          return { conflict: true, created: false, note: null };
        }
        const format: NoteFormat = input.format || "markdown";
        const tagsJson = JSON.stringify(input.tags ?? []);
        const title = input.title ?? "";

        this.db
          .prepare(
            `INSERT INTO notes (
               id, owner_id, title, content, format, tags, revision,
               deleted, client_updated_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)`
          )
          .run(
            input.id,
            input.ownerId,
            title,
            input.content,
            format,
            tagsJson,
            input.clientUpdatedAt ?? null,
            now,
            now
          );

        return { conflict: false, created: true, note: this.getNote(input.id)! };
      }

      if (existing.ownerId !== input.ownerId) {
        throw new HttpError(403, "Note belongs to another user", "FORBIDDEN");
      }

      if (
        input.expectedRevision !== undefined &&
        existing.revision !== input.expectedRevision
      ) {
        return { conflict: true, created: false, note: existing };
      }

      if (
        input.expectedUpdatedAt !== undefined &&
        existing.updatedAt > input.expectedUpdatedAt
      ) {
        return { conflict: true, created: false, note: existing };
      }

      const nextRev = existing.revision + 1;
      const nextTitle = input.title ?? existing.title;
      const nextFormat = input.format ?? existing.format;
      const nextTags = JSON.stringify(input.tags ?? existing.tags);

      this.db
        .prepare(
          `UPDATE notes
           SET title = ?, content = ?, format = ?, tags = ?, revision = ?,
               deleted = 0, client_updated_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          nextTitle,
          input.content,
          nextFormat,
          nextTags,
          nextRev,
          input.clientUpdatedAt ?? null,
          now,
          input.id
        );

      return { conflict: false, created: false, note: this.getNote(input.id)! };
    });

    return run();
  }

  deleteNote(
    id: string,
    ownerId: string,
    expectedRevision?: number
  ): { found: boolean; conflict: boolean; note: NoteRecord | null } {
    const run = this.db.transaction(() => {
      const existing = this.getNote(id);
      if (!existing) {
        return { found: false, conflict: false, note: null };
      }
      if (existing.ownerId !== ownerId) {
        throw new HttpError(403, "Forbidden", "FORBIDDEN");
      }
      if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
        return { found: true, conflict: true, note: existing };
      }

      const now = Date.now();
      const nextRev = existing.revision + 1;
      this.db
        .prepare(
          `UPDATE notes SET deleted = 1, content = '', revision = ?, updated_at = ? WHERE id = ?`
        )
        .run(nextRev, now, id);

      return { found: true, conflict: false, note: this.getNote(id)! };
    });

    return run();
  }

  async backup(destDir: string): Promise<string[]> {
    await fsp.mkdir(destDir, { recursive: true });
    const dbBackupPath = path.join(destDir, "db.sqlite");
    await this.db.backup(dbBackupPath);
    return [dbBackupPath];
  }

  private mapRow(row: RawNoteRow): NoteRecord {
    return {
      id: row.id,
      ownerId: row.owner_id,
      title: row.title,
      content: row.content,
      format: row.format,
      tags: JSON.parse(row.tags) as string[],
      revision: row.revision,
      deleted: row.deleted === 1,
      clientUpdatedAt: row.client_updated_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
