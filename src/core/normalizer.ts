import type { IncomingHttpHeaders } from "node:http";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import { parseCookies } from "./http-utils.js";
import type { ServiceContext, ServiceResolutionSource } from "./types.js";

const VALID_SERVICE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface NormalizerOptions {
  cookieName?: string;
  knownServices?: Set<string>;
}

/**
 * Sanitizes and normalizes a subpath so it always begins with "/" and cannot traverse upward.
 */
export function sanitizeSubPath(rawSubPath: string): string {
  const collapsed = rawSubPath.replace(/\/+/g, "/");
  const normalized = path.posix.normalize(collapsed.startsWith("/") ? collapsed : `/${collapsed}`);
  if (normalized === "/" || normalized === "/.") return "/";
  // Prevent any leading ".." after posix.normalize
  const cleaned = normalized.replace(/^(\/\.\.)+/, "") || "/";
  return cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
}

function normalizeServiceIdentifier(raw: string): string | null {
  const candidate = raw.trim().toLowerCase();
  return VALID_SERVICE_NAME.test(candidate) ? candidate : null;
}

/**
 * Parses malformed `?service=logseq/some/endpoint` or `?service=logseq/graphs?action=list`
 * into `{ service: "logseq", subPath: "/some/endpoint", extraQuery }`.
 */
function parseServiceQueryValue(rawValue: string): {
  service: string | null;
  embeddedSubPath: string;
  extraQuery: URLSearchParams | null;
} {
  let value = rawValue.trim();
  let extraQuery: URLSearchParams | null = null;

  // Handle clients that naively concatenate `?foo=bar` onto `?service=logseq/path`
  const qIndex = value.indexOf("?");
  if (qIndex !== -1) {
    const extraRaw = value.slice(qIndex + 1);
    value = value.slice(0, qIndex);
    extraQuery = new URLSearchParams(extraRaw);
  }

  const trimmedLeading = value.replace(/^\/+/, "");
  const slashIndex = trimmedLeading.indexOf("/");
  if (slashIndex === -1) {
    return {
      service: normalizeServiceIdentifier(trimmedLeading),
      embeddedSubPath: "",
      extraQuery,
    };
  }

  const servicePart = trimmedLeading.slice(0, slashIndex);
  const subPart = trimmedLeading.slice(slashIndex);
  return {
    service: normalizeServiceIdentifier(servicePart),
    embeddedSubPath: subPart,
    extraQuery,
  };
}

/**
 * Normalizes incoming HTTP and WebSocket Upgrade requests into a consistent ServiceContext.
 *
 * Supported patterns:
 * 1. Primary: `/type?service=logseq` or `/type/api/graphs?service=logseq`
 * 2. Malformed client append: `/type?service=logseq/some/endpoint`
 *    or `/type?service=logseq/some/endpoint?foo=bar`
 * 3. Path prefix: `/s/logseq/some/endpoint` or `/type/logseq/some/endpoint` (if knownServices includes "logseq")
 * 4. Header fallback: `X-Service-Name: logseq` on `/type/...` or `/...`
 * 5. Cookie fallback: `Cookie: sync_service=logseq` when query & header were dropped on sub-requests
 */
export function normalizeServiceRequest(
  rawUrl: string,
  headers: IncomingHttpHeaders,
  options: NormalizerOptions = {}
): ServiceContext | null {
  const cookieName = options.cookieName || "sync_service";
  const parsed = new URL(rawUrl || "/", "http://gateway.local");

  // Extract base path segment after `/type` if present
  let pathRemainder = parsed.pathname;
  if (pathRemainder === "/type") {
    pathRemainder = "";
  } else if (pathRemainder.startsWith("/type/")) {
    pathRemainder = pathRemainder.slice("/type".length);
  }

  const query = new URLSearchParams(parsed.searchParams);
  let service: string | null = null;
  let source: ServiceResolutionSource | null = null;
  let embeddedSubPath = "";

  // 1 & 2. Check `?service=...`
  const rawServiceParam = query.get("service");
  if (rawServiceParam) {
    query.delete("service");
    const parsedService = parseServiceQueryValue(rawServiceParam);
    if (parsedService.service) {
      service = parsedService.service;
      source = "query";
      embeddedSubPath = parsedService.embeddedSubPath;
      if (parsedService.extraQuery) {
        for (const [k, v] of parsedService.extraQuery.entries()) {
          if (!query.has(k)) {
            query.append(k, v);
          }
        }
      }
    }
  }

  // 3. Check `/s/<service>/...` or `/type/<knownService>/...` when query param is absent
  if (!service) {
    if (parsed.pathname === "/s" || parsed.pathname.startsWith("/s/")) {
      const rest = parsed.pathname.slice(2).replace(/^\/+/, "");
      const slashIdx = rest.indexOf("/");
      const candidate = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
      const valid = normalizeServiceIdentifier(candidate);
      if (valid) {
        service = valid;
        source = "path";
        pathRemainder = slashIdx === -1 ? "/" : rest.slice(slashIdx);
      }
    } else if (parsed.pathname.startsWith("/type/") && options.knownServices) {
      const rest = parsed.pathname.slice("/type/".length);
      const slashIdx = rest.indexOf("/");
      const candidate = (slashIdx === -1 ? rest : rest.slice(0, slashIdx)).toLowerCase();
      if (options.knownServices.has(candidate)) {
        service = candidate;
        source = "path";
        pathRemainder = slashIdx === -1 ? "/" : rest.slice(slashIdx);
      }
    }
  }

  // 4. Check `X-Service-Name` header
  if (!service) {
    const headerVal = headers["x-service-name"];
    const rawHeader = Array.isArray(headerVal) ? headerVal[0] : headerVal;
    if (rawHeader) {
      const valid = normalizeServiceIdentifier(rawHeader);
      if (valid) {
        service = valid;
        source = "header";
      }
    }
  }

  // 5. Check fallback cookie
  if (!service) {
    const cookies = parseCookies(headers.cookie);
    const cookieVal = cookies[cookieName];
    if (cookieVal) {
      const valid = normalizeServiceIdentifier(cookieVal);
      if (valid) {
        service = valid;
        source = "cookie";
      }
    }
  }

  if (!service || !source) {
    return null;
  }

  // Combine pathRemainder (from `/type/<path>`) and embeddedSubPath (from `?service=logseq/<path>`)
  const combined = `${pathRemainder || ""}${embeddedSubPath || ""}`;
  const subPath = sanitizeSubPath(combined || "/");

  return {
    service,
    subPath,
    query,
    source,
    rawUrl,
  };
}

export interface MiddlewareConfig {
  enableServiceCookie: boolean;
  serviceCookieName: string;
  serviceCookieTtlSeconds: number;
  knownServices: Set<string>;
}

export function createServiceNormalizerMiddleware(config: MiddlewareConfig) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ctx = normalizeServiceRequest(req.originalUrl || req.url, req.headers, {
      cookieName: config.serviceCookieName,
      knownServices: config.knownServices,
    });

    if (ctx) {
      req.syncContext = ctx;
      res.setHeader("X-Resolved-Service", ctx.service);

      // Persist fallback cookie when service was explicitly passed via query or header
      // so follow-up sub-requests that strip query params retain service context.
      if (
        config.enableServiceCookie &&
        (ctx.source === "query" || ctx.source === "header")
      ) {
        const isHttps = req.secure || req.headers["x-forwarded-proto"] === "https";
        res.cookie(config.serviceCookieName, ctx.service, {
          httpOnly: true,
          sameSite: "lax",
          path: "/",
          maxAge: config.serviceCookieTtlSeconds * 1000,
          secure: isHttps,
        });
      }
    }

    next();
  };
}
