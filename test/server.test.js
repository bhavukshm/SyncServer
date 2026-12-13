const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { after, before, describe, it } = require("node:test");
const { WebSocket } = require("ws");
const { normalizeServiceRequest, sanitizeSubPath } = require("../lib/normalizer");
const { createGatewayServer } = require("../server");

function nextWsMessage(ws) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("WS message timeout")), 3000);
    ws.once("message", (data) => {
      clearTimeout(t);
      resolve(JSON.parse(data.toString("utf8")));
    });
  });
}

describe("normalizeServiceRequest", () => {
  const knownServices = new Set(["logseq", "notes"]);

  it("parses primary, malformed ?service=logseq/path, double-?, headers, and cookies", () => {
    assert.equal(sanitizeSubPath("/../../etc/passwd"), "/etc/passwd");

    const a = normalizeServiceRequest("/type?service=logseq", {}, { knownServices });
    assert.equal(a.service, "logseq");
    assert.equal(a.subPath, "/");

    const b = normalizeServiceRequest("/type?service=logseq/some/endpoint&x=1", {}, { knownServices });
    assert.equal(b.service, "logseq");
    assert.equal(b.subPath, "/some/endpoint");
    assert.equal(b.query.get("x"), "1");

    const c = normalizeServiceRequest("/type?service=logseq/graphs?since=10", {}, { knownServices });
    assert.equal(c.service, "logseq");
    assert.equal(c.subPath, "/graphs");
    assert.equal(c.query.get("since"), "10");

    const d = normalizeServiceRequest("/notes/doc-1", { "x-service-name": "notes" }, { knownServices });
    assert.equal(d.service, "notes");
    assert.equal(d.subPath, "/notes/doc-1");

    const e = normalizeServiceRequest("/assets/123", { cookie: "sync_service=logseq" }, { knownServices });
    assert.equal(e.service, "logseq");
    assert.equal(e.subPath, "/assets/123");
  });
});

describe("Sync Server integration", () => {
  let tmpDir;
  let gateway;
  let baseUrl;
  let wsBaseUrl;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "simple-sync-test-"));
    gateway = createGatewayServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: tmpDir,
      adminToken: "admin-secret",
    });
    await gateway.start();
    const addr = gateway.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await gateway.stop();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("responds to /health and service ?action=health without requiring setup", async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.services.logseq.status, "ok");
    assert.equal(json.services.notes.status, "ok");

    const lsHealth = await fetch(`${baseUrl}/type?service=logseq&action=health`);
    assert.equal(lsHealth.status, 200);
    assert.equal((await lsHealth.json()).service, "logseq");
  });

  it("syncs notes via malformed URL, cookie fallback, and detects 409 conflicts", async () => {
    const put1 = await fetch(`${baseUrl}/type?service=notes/notes/todo`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Todo", content: "v1" }),
    });
    assert.equal(put1.status, 201);
    const cookie = put1.headers.get("set-cookie").split(";")[0];

    // Follow-up without ?service= uses cookie
    const get1 = await fetch(`${baseUrl}/notes/todo`, { headers: { Cookie: cookie } });
    assert.equal(get1.status, 200);
    assert.equal((await get1.json()).note.content, "v1");

    // Stale expectedRevision -> 409 Conflict
    const conflict = await fetch(`${baseUrl}/type/notes/todo?service=notes`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "stale", expectedRevision: 0 }),
    });
    assert.equal(conflict.status, 409);
  });

  it("syncs Logseq graphs, assets, and WebSocket tx/batch + pull", async () => {
    const g = await fetch(`${baseUrl}/type/graphs?service=logseq`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "my-graph", name: "My Graph" }),
    });
    assert.equal(g.status, 201);

    // Asset prepare + PUT + GET
    const bytes = Buffer.from("hello-asset");
    const sha = crypto.createHash("sha256").update(bytes).digest("hex");
    const prep = await fetch(`${baseUrl}/type/assets?service=logseq`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "prepare",
        graphId: "my-graph",
        size: bytes.length,
        checksum: sha,
      }),
    });
    assert.equal(prep.status, 200);
    const { assetKey } = await prep.json();

    const up = await fetch(`${baseUrl}/type/assets/${encodeURIComponent(assetKey)}?service=logseq`, {
      method: "PUT",
      headers: { "x-amz-meta-checksum": sha },
      body: bytes,
    });
    assert.equal(up.status, 200);

    const dl = await fetch(`${baseUrl}/type/assets/${encodeURIComponent(assetKey)}?service=logseq`);
    assert.equal(dl.status, 200);
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), bytes);

    // WebSocket sync between two clients
    const wsA = new WebSocket(`${wsBaseUrl}/type?service=logseq&graphId=my-graph`);
    const wsB = new WebSocket(`${wsBaseUrl}/type?service=logseq/ws&graphId=my-graph`);
    await Promise.all([
      new Promise((res, rej) => { wsA.once("open", res); wsA.once("error", rej); }),
      new Promise((res, rej) => { wsB.once("open", res); wsB.once("error", rej); }),
    ]);

    try {
      const ackP = nextWsMessage(wsA);
      const bcastP = nextWsMessage(wsB);
      wsA.send(JSON.stringify({ type: "tx/batch", requestId: "1", ops: [{ op: "add", v: 1 }] }));
      const [ack, bcast] = await Promise.all([ackP, bcastP]);
      assert.equal(ack.type, "tx/ok");
      assert.equal(ack.headTx, 1);
      assert.equal(bcast.type, "tx/batch");

      const pullP = nextWsMessage(wsB);
      wsB.send(JSON.stringify({ type: "pull", requestId: "2", afterTx: 0 }));
      const pulled = await pullP;
      assert.equal(pulled.type, "pull/ok");
      assert.equal(pulled.txs.length, 1);
    } finally {
      wsA.close();
      wsB.close();
    }
  });

  it("runs online SQLite backup via /admin/backup", async () => {
    const out = path.join(tmpDir, "backup-out");
    const res = await fetch(`${baseUrl}/admin/backup?targetDir=${encodeURIComponent(out)}`, {
      method: "POST",
      headers: { Authorization: "Bearer admin-secret" },
    });
    assert.equal(res.status, 200);
    assert.equal(fs.existsSync(path.join(out, "logseq", "db.sqlite")), true);
    assert.equal(fs.existsSync(path.join(out, "notes", "db.sqlite")), true);
  });
});
