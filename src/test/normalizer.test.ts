import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeServiceRequest, sanitizeSubPath } from "../core/normalizer.js";

describe("sanitizeSubPath", () => {
  it("normalizes slashes and prevents directory traversal", () => {
    assert.equal(sanitizeSubPath(""), "/");
    assert.equal(sanitizeSubPath("/"), "/");
    assert.equal(sanitizeSubPath("//api///graphs"), "/api/graphs");
    assert.equal(sanitizeSubPath("/../../etc/passwd"), "/etc/passwd");
  });
});

describe("normalizeServiceRequest", () => {
  const knownServices = new Set(["logseq", "notes"]);

  it("parses primary /type?service=logseq", () => {
    const ctx = normalizeServiceRequest("/type?service=logseq", {}, { knownServices });
    assert.ok(ctx);
    assert.equal(ctx.service, "logseq");
    assert.equal(ctx.subPath, "/");
    assert.equal(ctx.source, "query");
  });

  it("parses malformed ?service=logseq/some/endpoint", () => {
    const ctx = normalizeServiceRequest(
      "/type?service=logseq/some/endpoint&foo=bar",
      {},
      { knownServices }
    );
    assert.ok(ctx);
    assert.equal(ctx.service, "logseq");
    assert.equal(ctx.subPath, "/some/endpoint");
    assert.equal(ctx.query.get("foo"), "bar");
    assert.equal(ctx.query.has("service"), false);
    assert.equal(ctx.source, "query");
  });

  it("parses malformed double-question-mark ?service=logseq/graphs?since=42", () => {
    const ctx = normalizeServiceRequest(
      "/type?service=logseq/graphs?since=42",
      {},
      { knownServices }
    );
    assert.ok(ctx);
    assert.equal(ctx.service, "logseq");
    assert.equal(ctx.subPath, "/graphs");
    assert.equal(ctx.query.get("since"), "42");
  });

  it("preserves subpaths before ?service=logseq", () => {
    const ctx = normalizeServiceRequest(
      "/type/api/graphs/g1/txs?service=logseq&since=5",
      {},
      { knownServices }
    );
    assert.ok(ctx);
    assert.equal(ctx.service, "logseq");
    assert.equal(ctx.subPath, "/api/graphs/g1/txs");
    assert.equal(ctx.query.get("since"), "5");
  });

  it("resolves service from X-Service-Name header when query param is dropped", () => {
    const ctx = normalizeServiceRequest(
      "/notes/doc-1",
      { "x-service-name": "notes" },
      { knownServices }
    );
    assert.ok(ctx);
    assert.equal(ctx.service, "notes");
    assert.equal(ctx.subPath, "/notes/doc-1");
    assert.equal(ctx.source, "header");
  });

  it("resolves service from fallback cookie when query and header are absent", () => {
    const ctx = normalizeServiceRequest(
      "/type/assets/abc",
      { cookie: "other=1; sync_service=logseq" },
      { knownServices, cookieName: "sync_service" }
    );
    assert.ok(ctx);
    assert.equal(ctx.service, "logseq");
    assert.equal(ctx.subPath, "/assets/abc");
    assert.equal(ctx.source, "cookie");
  });

  it("resolves /s/<service>/... path prefix fallback", () => {
    const ctx = normalizeServiceRequest("/s/notes/notes/item-1", {}, { knownServices });
    assert.ok(ctx);
    assert.equal(ctx.service, "notes");
    assert.equal(ctx.subPath, "/notes/item-1");
    assert.equal(ctx.source, "path");
  });

  it("returns null when no service identifier is present", () => {
    const ctx = normalizeServiceRequest("/type/unknown", {}, { knownServices });
    assert.equal(ctx, null);
  });
});
