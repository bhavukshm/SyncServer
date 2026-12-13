import http, { type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import express, { type NextFunction, type Request, type Response } from "express";
import { extractBearerToken, HttpError, sendError, sendJson, timingSafeEqualStr } from "./http-utils.js";
import type { Logger } from "./logger.js";
import { createServiceNormalizerMiddleware, normalizeServiceRequest } from "./normalizer.js";
import type { ServiceRegistry } from "./registry.js";
import type { GatewayConfig, GatewayIncomingMessage } from "./types.js";

export interface GatewayApp {
  app: express.Express;
  server: http.Server;
  start(): Promise<void>;
  stop(): Promise<void>;
}

function isAdminAuthorized(req: Request, adminToken: string): boolean {
  if (!adminToken) return false;
  const bearer = extractBearerToken(req);
  if (bearer && timingSafeEqualStr(bearer, adminToken)) return true;
  const headerToken = req.headers["x-db-sync-admin-token"] ?? req.headers["x-admin-token"];
  const rawHeader = Array.isArray(headerToken) ? headerToken[0] : headerToken;
  if (rawHeader && timingSafeEqualStr(rawHeader.trim(), adminToken)) return true;
  return false;
}

function rejectUpgrade(socket: Duplex, statusCode: number, statusText: string, message: string): void {
  if (socket.destroyed) return;
  const body = JSON.stringify({ ok: false, error: message });
  socket.write(
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      `Connection: close\r\n\r\n` +
      body
  );
  socket.destroy();
}

export function createGatewayServer(
  config: GatewayConfig,
  registry: ServiceRegistry,
  logger: Logger
): GatewayApp {
  const app = express();
  app.disable("x-powered-by");
  if (config.trustProxy) {
    app.set("trust proxy", true);
  }

  const knownServices = registry.names();

  // Request logging middleware
  app.use((req: Request, res: Response, next: NextFunction) => {
    const start = Date.now();
    res.on("finish", () => {
      logger.debug("http_request", {
        method: req.method,
        url: req.originalUrl,
        service: req.syncContext?.service,
        subPath: req.syncContext?.subPath,
        status: res.statusCode,
        durationMs: Date.now() - start,
      });
    });
    next();
  });

  // Global liveness & aggregated health endpoint
  app.get("/health", async (_req: Request, res: Response) => {
    const health = await registry.healthCheckAll();
    const httpStatus = health.status === "error" ? 503 : 200;
    sendJson(res, httpStatus, {
      ok: health.status !== "error",
      status: health.status,
      timestamp: new Date().toISOString(),
      services: health.services,
    });
  });

  // Admin endpoints (protected by ADMIN_TOKEN)
  app.get("/admin/services", (req: Request, res: Response) => {
    if (!isAdminAuthorized(req, config.adminToken)) {
      sendError(res, 401, "Unauthorized: valid ADMIN_TOKEN required", "UNAUTHORIZED");
      return;
    }
    sendJson(res, 200, {
      ok: true,
      services: Array.from(knownServices),
    });
  });

  app.post("/admin/backup", async (req: Request, res: Response) => {
    if (!isAdminAuthorized(req, config.adminToken)) {
      sendError(res, 401, "Unauthorized: valid ADMIN_TOKEN required", "UNAUTHORIZED");
      return;
    }
    const serviceFilter = typeof req.query.service === "string" ? req.query.service.trim().toLowerCase() : "";
    const targetDir = typeof req.query.targetDir === "string" ? req.query.targetDir.trim() : undefined;

    if (serviceFilter) {
      const adapter = registry.get(serviceFilter);
      if (!adapter) {
        sendError(res, 404, `Unknown service '${serviceFilter}'`, "UNKNOWN_SERVICE");
        return;
      }
      const result = await adapter.backup(targetDir);
      sendJson(res, result.ok ? 200 : 500, { ok: result.ok, results: [result] });
      return;
    }

    const results = await registry.backupAll(targetDir);
    const allOk = results.every((r) => r.ok);
    sendJson(res, allOk ? 200 : 500, { ok: allOk, results });
  });

  // Normalize service context for `/type`, `/type/*`, `/s/:service/*`, and fallback sub-requests
  app.use(
    createServiceNormalizerMiddleware({
      enableServiceCookie: config.enableServiceCookie,
      serviceCookieName: config.serviceCookieName,
      serviceCookieTtlSeconds: config.serviceCookieTtlSeconds,
      knownServices,
    })
  );

  // Dynamic service dispatcher
  app.all("*", async (req: Request, res: Response, next: NextFunction) => {
    const ctx = req.syncContext;

    if (!ctx) {
      if (req.path === "/type" || req.path.startsWith("/type/")) {
        sendError(
          res,
          400,
          "Missing 'service' parameter (expected /type?service=<name> or X-Service-Name header)",
          "MISSING_SERVICE"
        );
        return;
      }
      sendError(res, 404, `Route not found: ${req.method} ${req.path}`, "NOT_FOUND");
      return;
    }

    const adapter = registry.get(ctx.service);
    if (!adapter) {
      sendError(
        res,
        404,
        `Service '${ctx.service}' is not enabled or registered`,
        "UNKNOWN_SERVICE",
        { availableServices: Array.from(knownServices) }
      );
      return;
    }

    // Standard gateway health action shortcut: `/type?service=<name>&action=health`
    if (req.method === "GET" && ctx.query.get("action") === "health" && ctx.subPath === "/") {
      try {
        const health = await adapter.healthCheck();
        sendJson(res, health.status === "error" ? 503 : 200, {
          ok: health.status !== "error",
          ...health,
        });
      } catch (err) {
        next(err);
      }
      return;
    }

    try {
      await adapter.handleHttp(req, res);
    } catch (err) {
      next(err);
    }
  });

  // Centralized error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      sendError(res, err.statusCode, err.message, err.code, err.details);
      return;
    }
    logger.error("unhandled_http_error", {
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    sendError(res, 500, "Internal server error", "INTERNAL_ERROR");
  });

  const server = http.createServer(app);

  // WebSocket Upgrade router using the exact same service normalizer
  server.on("upgrade", async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const ctx = normalizeServiceRequest(req.url || "/", req.headers, {
      cookieName: config.serviceCookieName,
      knownServices,
    });

    if (!ctx) {
      rejectUpgrade(
        socket,
        400,
        "Bad Request",
        "Missing 'service' parameter on WebSocket upgrade"
      );
      return;
    }

    const adapter = registry.get(ctx.service);
    if (!adapter) {
      rejectUpgrade(
        socket,
        404,
        "Not Found",
        `Service '${ctx.service}' is not enabled or registered`
      );
      return;
    }

    (req as GatewayIncomingMessage).syncContext = ctx;

    try {
      await adapter.handleUpgrade(req, socket, head);
    } catch (err) {
      logger.error("ws_upgrade_error", {
        service: ctx.service,
        error: err instanceof Error ? err.message : String(err),
      });
      rejectUpgrade(socket, 500, "Internal Server Error", "WebSocket upgrade failed");
    }
  });

  return {
    app,
    server,
    async start() {
      await registry.initAll();
      await new Promise<void>((resolve) => {
        server.listen(config.port, config.host, () => {
          logger.info("Sync Gateway listening", {
            host: config.host,
            port: config.port,
            baseUrl: config.baseUrl,
            enabledServices: Array.from(knownServices),
          });
          resolve();
        });
      });
    },
    async stop() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await registry.shutdownAll();
    },
  };
}
