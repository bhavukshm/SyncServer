import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { WebSocket } from "ws";
import { Logger } from "../core/logger.js";
import { createGatewayServer, type GatewayApp } from "../core/server.js";
import type { GatewayConfig } from "../core/types.js";
import { createConfiguredRegistry } from "../services.config.js";

function makeTestConfig(tmpDir: string): GatewayConfig {
  return {
    nodeEnv: "test",
    host: "127.0.0.1",
    port: 0,
    baseUrl: "http://127.0.0.1",
    trustProxy: true,
    logLevel: "error",
    enabledServices: ["logseq", "notes"],
    dataDir: tmpDir,
    adminToken: "test-admin-token",
    enableServiceCookie: true,
    serviceCookieName: "sync_service",
    serviceCookieTtlSeconds: 3600,
    logseq: {
      dataDir: path.join(tmpDir, "logseq"),
      dbPath: path.join(tmpDir, "logseq", "db.sqlite"),
      assetsDir: path.join(tmpDir, "logseq", "assets"),
      maxAssetBytes: 10 * 1024 * 1024,
      authMode: "bypass",
      allowAnonymous: false,
      apiToken: "test-logseq-token",
      defaultUserId: "tester",
      jwtSecret: "",
      jwtIssuer: "",
      jwtAudience: "",
      cognitoRegion: "us-east-1",
      cognitoUserPoolId: "",
      cognitoClientId: "",
      cognitoIssuer: "",
      cognitoJwksUrl: "",
    },
    notes: {
      dataDir: path.join(tmpDir, "notes"),
      dbPath: path.join(tmpDir, "notes", "db.sqlite"),
      apiToken: "test-notes-token",
      allowAnonymous: false,
      defaultUserId: "tester",
      maxContentBytes: 1024 * 1024,
    },
  };
}

function nextWsMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for WS message")), 3000);
    ws.once("message", (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
    });
  });
}

describe("Sync Gateway integration", () => {
  let tmpDir: string;
  let gateway: GatewayApp;
  let baseUrl: string;
  let wsBaseUrl: string;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "sync-gateway-test-"));
    const config = makeTestConfig(tmpDir);
    const logger = new Logger("test", "error");
    const registry = createConfiguredRegistry(config, logger);
    gateway = createGatewayServer(config, registry, logger);
    await gateway.start();

    const addr = gateway.server.address();
    assert.ok(addr && typeof addr === "object");
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
    config.baseUrl = baseUrl;
  });

  after(async () => {
    await gateway.stop();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("serves global /health and per-service ?action=health", async () => {
    const globalRes = await fetch(`${baseUrl}/health`);
    assert.equal(globalRes.status, 200);
    const globalJson = (await globalRes.json()) as {
      ok: boolean;
      services: Record<string, { status: string }>;
    };
    assert.equal(globalJson.ok, true);
    assert.equal(globalJson.services.logseq.status, "ok");
    assert.equal(globalJson.services.notes.status, "ok");

    const logseqRes = await fetch(`${baseUrl}/type?service=logseq&action=health`);
    assert.equal(logseqRes.status, 200);
    const logseqJson = (await logseqRes.json()) as { ok: boolean; service: string };
    assert.equal(logseqJson.ok, true);
    assert.equal(logseqJson.service, "logseq");
  });

  it("handles malformed ?service=notes/notes/<id>, conflict detection, and cookie fallback", async () => {
    // Unauthorized check
    const unauth = await fetch(`${baseUrl}/type?service=notes/notes`);
    assert.equal(unauth.status, 401);

    // Create note using malformed URL `/type?service=notes/notes/welcome`
    const putRes = await fetch(`${baseUrl}/type?service=notes/notes/welcome`, {
      method: "PUT",
      headers: {
        Authorization: "Bearer test-notes-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: "Welcome",
        content: "# Hello World",
        format: "markdown",
        tags: ["intro"],
      }),
    });
    assert.equal(putRes.status, 201);
    const setCookie = putRes.headers.get("set-cookie");
    assert.ok(setCookie && setCookie.includes("sync_service=notes"));
    const cookiePair = setCookie.split(";")[0];

    const putJson = (await putRes.json()) as { ok: boolean; note: { revision: number } };
    assert.equal(putJson.note.revision, 1);

    // Follow-up request WITHOUT `?service=notes`, relying only on fallback cookie
    const getByCookie = await fetch(`${baseUrl}/notes/welcome`, {
      headers: {
        Authorization: "Bearer test-notes-token",
        Cookie: cookiePair,
      },
    });
    assert.equal(getByCookie.status, 200);
    const getJson = (await getByCookie.json()) as { note: { content: string; revision: number } };
    assert.equal(getJson.note.content, "# Hello World");

    // Stale expectedRevision triggers 409 Conflict
    const conflictRes = await fetch(`${baseUrl}/type/notes/welcome?service=notes`, {
      method: "PUT",
      headers: {
        Authorization: "Bearer test-notes-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        content: "stale edit",
        expectedRevision: 0,
      }),
    });
    assert.equal(conflictRes.status, 409);
    const conflictJson = (await conflictRes.json()) as { code: string; current: { revision: number } };
    assert.equal(conflictJson.code, "CONFLICT");
    assert.equal(conflictJson.current.revision, 1);

    // Batch sync endpoint
    const syncRes = await fetch(`${baseUrl}/type/notes/sync?service=notes`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-notes-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        changes: [
          {
            id: "welcome",
            content: "# Updated via sync",
            expectedRevision: 1,
          },
          {
            id: "second",
            content: "Second note",
          },
        ],
      }),
    });
    assert.equal(syncRes.status, 200);
    const syncJson = (await syncRes.json()) as {
      ok: boolean;
      applied: Array<{ id: string; revision: number }>;
    };
    assert.equal(syncJson.ok, true);
    assert.equal(syncJson.applied.length, 2);
  });

  it("supports Logseq graphs, prepare/PUT/complete/GET assets, and WebSocket tx/batch sync", async () => {
    const authHeaders = { Authorization: "Bearer test-logseq-token" };

    // 1. Create graph
    const createGraphRes = await fetch(`${baseUrl}/type/graphs?service=logseq`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ id: "graph-alpha", name: "Alpha Graph" }),
    });
    assert.equal(createGraphRes.status, 201);

    // 2. Prepare + Upload + Complete + Download binary asset
    const assetBytes = Buffer.from("binary-image-payload-123456");
    const checksum = crypto.createHash("sha256").update(assetBytes).digest("hex");

    const prepRes = await fetch(`${baseUrl}/type?service=logseq/assets`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "prepare",
        graphId: "graph-alpha",
        filename: "diagram.png",
        contentType: "image/png",
        size: assetBytes.length,
        checksum,
      }),
    });
    assert.equal(prepRes.status, 200);
    const prepJson = (await prepRes.json()) as {
      assetKey: string;
      uploadUrl: string;
      headers: Record<string, string>;
    };
    assert.ok(prepJson.uploadUrl.includes("service=logseq"));

    const uploadRes = await fetch(prepJson.uploadUrl, {
      method: "PUT",
      headers: { ...authHeaders, ...prepJson.headers },
      body: assetBytes,
    });
    assert.equal(uploadRes.status, 200);

    const completeRes = await fetch(`${baseUrl}/type/assets?service=logseq`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "complete",
        assetKey: prepJson.assetKey,
      }),
    });
    assert.equal(completeRes.status, 200);

    const downloadRes = await fetch(
      `${baseUrl}/type/assets/${encodeURIComponent(prepJson.assetKey)}?service=logseq`,
      { headers: authHeaders }
    );
    assert.equal(downloadRes.status, 200);
    const downloaded = Buffer.from(await downloadRes.arrayBuffer());
    assert.deepEqual(downloaded, assetBytes);

    // 3. WebSocket real-time sync between two clients
    const wsA = new WebSocket(
      `${wsBaseUrl}/type?service=logseq/ws&graphId=graph-alpha&token=test-logseq-token`
    );
    const wsB = new WebSocket(
      `${wsBaseUrl}/type?service=logseq&graphId=graph-alpha`,
      { headers: { Authorization: "Bearer test-logseq-token" } }
    );

    await Promise.all([
      new Promise<void>((resolve, reject) => {
        wsA.once("open", () => resolve());
        wsA.once("error", reject);
      }),
      new Promise<void>((resolve, reject) => {
        wsB.once("open", () => resolve());
        wsB.once("error", reject);
      }),
    ]);

    try {
      const ackPromise = nextWsMessage(wsA);
      const broadcastPromise = nextWsMessage(wsB);

      wsA.send(
        JSON.stringify({
          type: "tx/batch",
          requestId: "req-1",
          ops: [{ op: "add", entity: 100, attr: ":block/title", val: "Hello DB Graph" }],
        })
      );

      const [ack, broadcast] = await Promise.all([ackPromise, broadcastPromise]);
      assert.equal(ack.type, "tx/ok");
      assert.equal(ack.headTx, 1);
      assert.equal(broadcast.type, "tx/batch");
      assert.equal(broadcast.headTx, 1);

      // Client B pulls from tx 0
      const pullPromise = nextWsMessage(wsB);
      wsB.send(JSON.stringify({ type: "pull", requestId: "req-2", afterTx: 0 }));
      const pullOk = await pullPromise;
      assert.equal(pullOk.type, "pull/ok");
      assert.equal(pullOk.headTx, 1);
      assert.equal((pullOk.txs as unknown[]).length, 1);
    } finally {
      wsA.close();
      wsB.close();
    }
  });

  it("triggers SQLite hot backups via /admin/backup", async () => {
    const backupTarget = path.join(tmpDir, "admin-backups");
    const res = await fetch(
      `${baseUrl}/admin/backup?targetDir=${encodeURIComponent(backupTarget)}`,
      {
        method: "POST",
        headers: { Authorization: "Bearer test-admin-token" },
      }
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      ok: boolean;
      results: Array<{ service: string; ok: boolean }>;
    };
    assert.equal(json.ok, true);
    assert.equal(json.results.length, 2);
    assert.equal(fs.existsSync(path.join(backupTarget, "logseq", "db.sqlite")), true);
    assert.equal(fs.existsSync(path.join(backupTarget, "notes", "db.sqlite")), true);
  });
});
