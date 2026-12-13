const path = require("node:path");

const VALID_SERVICE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function sanitizeSubPath(raw) {
  const collapsed = String(raw || "/").replace(/\/+/g, "/");
  const normalized = path.posix.normalize(collapsed.startsWith("/") ? collapsed : `/${collapsed}`);
  if (normalized === "/" || normalized === "/.") return "/";
  const cleaned = normalized.replace(/^(\/\.\.)+/, "") || "/";
  return cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
}

function normalizeServiceName(raw) {
  const val = String(raw || "").trim().toLowerCase();
  return VALID_SERVICE.test(val) ? val : null;
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Normalizes HTTP and WebSocket Upgrade requests into `{ service, subPath, query, source }`.
 * Handles:
 * - `/type?service=logseq` or `/type/graphs?service=logseq`
 * - Malformed `/type?service=logseq/some/endpoint` or `/type?service=logseq/graphs?since=1`
 * - Path prefix `/s/logseq/...` or `/type/logseq/...`
 * - Header fallback `X-Service-Name: logseq`
 * - Cookie fallback `sync_service=logseq`
 */
function normalizeServiceRequest(rawUrl, headers = {}, options = {}) {
  const cookieName = options.cookieName || "sync_service";
  const knownServices = options.knownServices || null;
  const parsed = new URL(rawUrl || "/", "http://gateway.local");

  let pathRemainder = parsed.pathname;
  if (pathRemainder === "/type") {
    pathRemainder = "";
  } else if (pathRemainder.startsWith("/type/")) {
    pathRemainder = pathRemainder.slice("/type".length);
  }

  const query = new URLSearchParams(parsed.searchParams);
  let service = null;
  let source = null;
  let embeddedSubPath = "";

  const rawService = query.get("service");
  if (rawService) {
    query.delete("service");
    let value = rawService.trim();
    const qIdx = value.indexOf("?");
    if (qIdx !== -1) {
      const extraParams = new URLSearchParams(value.slice(qIdx + 1));
      for (const [k, v] of extraParams.entries()) {
        if (!query.has(k)) query.append(k, v);
      }
      value = value.slice(0, qIdx);
    }
    const trimmed = value.replace(/^\/+/, "");
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx === -1) {
      service = normalizeServiceName(trimmed);
    } else {
      service = normalizeServiceName(trimmed.slice(0, slashIdx));
      embeddedSubPath = trimmed.slice(slashIdx);
    }
    if (service) source = "query";
  }

  if (!service) {
    if (parsed.pathname === "/s" || parsed.pathname.startsWith("/s/")) {
      const rest = parsed.pathname.slice(2).replace(/^\/+/, "");
      const slashIdx = rest.indexOf("/");
      const candidate = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
      service = normalizeServiceName(candidate);
      if (service) {
        source = "path";
        pathRemainder = slashIdx === -1 ? "/" : rest.slice(slashIdx);
      }
    } else if (parsed.pathname.startsWith("/type/") && knownServices) {
      const rest = parsed.pathname.slice("/type/".length);
      const slashIdx = rest.indexOf("/");
      const candidate = (slashIdx === -1 ? rest : rest.slice(0, slashIdx)).toLowerCase();
      if (knownServices.has(candidate)) {
        service = candidate;
        source = "path";
        pathRemainder = slashIdx === -1 ? "/" : rest.slice(slashIdx);
      }
    }
  }

  if (!service) {
    const h = headers["x-service-name"];
    const rawHeader = Array.isArray(h) ? h[0] : h;
    if (rawHeader) {
      service = normalizeServiceName(rawHeader);
      if (service) source = "header";
    }
  }

  if (!service) {
    const cookies = parseCookies(headers.cookie);
    if (cookies[cookieName]) {
      service = normalizeServiceName(cookies[cookieName]);
      if (service) source = "cookie";
    }
  }

  if (!service || !source) return null;

  return {
    service,
    subPath: sanitizeSubPath(`${pathRemainder}${embeddedSubPath}` || "/"),
    query,
    source,
    rawUrl,
  };
}

module.exports = { normalizeServiceRequest, sanitizeSubPath, parseCookies };
