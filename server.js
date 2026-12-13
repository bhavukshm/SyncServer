const http = require("node:http");
const path = require("node:path");
const dotenv = require("dotenv");
const express = require("express");
const { HttpError, extractToken, timingSafeEqualStr } = require("./lib/http");
const { normalizeServiceRequest } = require("./lib/normalizer");
const { loadServices } = require("./services.config");

function loadConfig(overrides = {}) {
  dotenv.config();
  const dataDir = path.resolve(overrides.dataDir || process.env.DATA_DIR || path.join(__dirname, "data"));
  const enabledServices = (
    overrides.enabledServices ||
    (process.env.ENABLED_SERVICES || "logseq,notes")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );

  return {
    host: process.env.HOST || "0.0.0.0",
    port: Number.parseInt(process.env.PORT || "8787", 10),
    baseUrl: (process.env.BASE_URL || `http://127.0.0.1:${process.env.PORT || 8787}`).replace(/\/+$/, ""),
    dataDir,
    enabledServices,
    apiToken: process.env.API_TOKEN || "",
    adminToken: process.env.ADMIN_TOKEN || process.env.API_TOKEN || "",
    enableServiceCookie: (process.env.ENABLE_SERVICE_COOKIE || "true").toLowerCase() !== "false",
    serviceCookieName: process.env.SERVICE_COOKIE_NAME || "sync_service",
    logseqDataDir: process.env.LOGSEQ_DATA_DIR,
    logseqDbPath: process.env.LOGSEQ_DB_PATH,
    logseqAssetsDir: process.env.LOGSEQ_ASSETS_DIR,
    logseqApiToken: process.env.LOGSEQ_API_TOKEN,
    logseqAuthMode: process.env.LOGSEQ_AUTH_MODE || "bypass",
    logseqJwtSecret: process.env.LOGSEQ_JWT_SECRET,
    cognitoJwksUrl: process.env.COGNITO_JWKS_URL,
    cognitoIssuer: process.env.COGNITO_ISSUER,
    cognitoClientId: process.env.COGNITO_CLIENT_ID,
    notesDataDir: process.env.NOTES_DATA_DIR,
    notesDbPath: process.env.NOTES_DB_PATH,
    notesApiToken: process.env.NOTES_API_TOKEN,
    ...overrides,
  };
}

function createGatewayServer(customConfig = {}) {
  const config = loadConfig(customConfig);
  const services = loadServices(config);
  const knownServices = new Set(services.keys());
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", true);

  app.get("/health", (_req, res) => {
    const details = {};
    for (const [name, adapter] of services.entries()) {
      details[name] = adapter.healthCheck();
    }
    res.json({ ok: true, services: details, timestamp: new Date().toISOString() });
  });

  app.post("/admin/backup", async (req, res) => {
    const token = extractToken(req) || req.headers["x-db-sync-admin-token"];
    if (config.adminToken && (!token || !timingSafeEqualStr(String(token), config.adminToken))) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }
    const targetDir = typeof req.query.targetDir === "string" ? req.query.targetDir : undefined;
    const results = [];
    for (const adapter of services.values()) {
      results.push(await adapter.backup(targetDir));
    }
    res.status(results.every((r) => r.ok) ? 200 : 500).json({ ok: results.every((r) => r.ok), results });
  });

  app.use((req, res, next) => {
    const ctx = normalizeServiceRequest(req.originalUrl || req.url, req.headers, {
      cookieName: config.serviceCookieName,
      knownServices,
    });
    if (ctx) {
      req.syncContext = ctx;
      res.setHeader("X-Resolved-Service", ctx.service);
      if (config.enableServiceCookie && (ctx.source === "query" || ctx.source === "header")) {
        const isHttps = req.secure || req.headers["x-forwarded-proto"] === "https";
        res.cookie(config.serviceCookieName, ctx.service, {
          httpOnly: true,
          sameSite: "lax",
          path: "/",
          maxAge: 3600 * 1000,
          secure: isHttps,
        });
      }
    }
    next();
  });

  app.all("*", async (req, res, next) => {
    const ctx = req.syncContext;
    if (!ctx) {
      return res.status(400).json({
        ok: false,
        error: "Missing service parameter. Use /type?service=logseq or /type?service=notes",
      });
    }
    const adapter = services.get(ctx.service);
    if (!adapter) {
      return res.status(404).json({
        ok: false,
        error: `Unknown service '${ctx.service}'`,
        available: Array.from(knownServices),
      });
    }
    try {
      await adapter.handleHttp(req, res);
    } catch (err) {
      next(err);
    }
  });

  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) {
      return res.status(err.statusCode).json({ ok: false, error: err.message, code: err.code });
    }
    console.error("[sync-gateway] Error:", err);
    res.status(500).json({ ok: false, error: "Internal server error" });
  });

  const server = http.createServer(app);

  server.on("upgrade", async (req, socket, head) => {
    const ctx = normalizeServiceRequest(req.url || "/", req.headers, {
      cookieName: config.serviceCookieName,
      knownServices,
    });
    if (!ctx || !services.has(ctx.service)) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\nUnknown service");
      socket.destroy();
      return;
    }
    req.syncContext = ctx;
    try {
      await services.get(ctx.service).handleUpgrade(req, socket, head);
    } catch (err) {
      console.error("[sync-gateway] WS upgrade error:", err);
      socket.destroy();
    }
  });

  return {
    app,
    server,
    services,
    async start() {
      for (const adapter of services.values()) {
        await adapter.init();
      }
      await new Promise((resolve) => {
        server.listen(config.port, config.host, () => {
          console.log(
            `[sync-gateway] Listening on http://${config.host}:${config.port} (services: ${Array.from(knownServices).join(", ")})`
          );
          resolve();
        });
      });
    },
    async stop() {
      await new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
      for (const adapter of services.values()) {
        if (adapter.shutdown) await adapter.shutdown();
      }
    },
  };
}

if (require.main === module) {
  const gateway = createGatewayServer();
  gateway.start().catch((err) => {
    console.error("[sync-gateway] Failed to start:", err);
    process.exit(1);
  });

  const shutdown = async () => {
    await gateway.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

module.exports = { createGatewayServer, loadConfig };
