import path from "node:path";
import dotenv from "dotenv";
import type { GatewayConfig, LogLevel, LogseqAuthMode } from "./types.js";

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function parseIntSafe(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseList(value: string | undefined, fallback: string[]): string[] {
  if (!value || !value.trim()) return fallback;
  return value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

export function loadConfig(envPath?: string): GatewayConfig {
  dotenv.config({ path: envPath });

  const dataDir = path.resolve(process.env.DATA_DIR || "/opt/sync-gateway/data");
  const logseqDataDir = path.resolve(process.env.LOGSEQ_DATA_DIR || path.join(dataDir, "logseq"));
  const notesDataDir = path.resolve(process.env.NOTES_DATA_DIR || path.join(dataDir, "notes"));

  const authModeRaw = (process.env.LOGSEQ_AUTH_MODE || "bypass").trim().toLowerCase();
  const authMode: LogseqAuthMode =
    authModeRaw === "jwt" || authModeRaw === "cognito" ? authModeRaw : "bypass";

  const logLevelRaw = (process.env.LOG_LEVEL || "info").trim().toLowerCase();
  const logLevel: LogLevel =
    logLevelRaw === "debug" || logLevelRaw === "warn" || logLevelRaw === "error"
      ? logLevelRaw
      : "info";

  const cognitoRegion = process.env.COGNITO_REGION || "us-east-1";
  const cognitoPoolId = process.env.COGNITO_USER_POOL_ID || "";
  const defaultCognitoIssuer = cognitoPoolId
    ? `https://cognito-idp.${cognitoRegion}.amazonaws.com/${cognitoPoolId}`
    : "";
  const cognitoIssuer = process.env.COGNITO_ISSUER || defaultCognitoIssuer;
  const cognitoJwksUrl =
    process.env.COGNITO_JWKS_URL ||
    (cognitoIssuer ? `${cognitoIssuer.replace(/\/+$/, "")}/.well-known/jwks.json` : "");

  return {
    nodeEnv: process.env.NODE_ENV || "production",
    host: process.env.HOST || "127.0.0.1",
    port: parseIntSafe(process.env.PORT, 8787),
    baseUrl: (process.env.BASE_URL || "http://127.0.0.1:8787").replace(/\/+$/, ""),
    trustProxy: parseBoolean(process.env.TRUST_PROXY, true),
    logLevel,
    enabledServices: parseList(process.env.ENABLED_SERVICES, ["logseq", "notes"]),
    dataDir,
    adminToken: process.env.ADMIN_TOKEN || "",
    enableServiceCookie: parseBoolean(process.env.ENABLE_SERVICE_COOKIE, true),
    serviceCookieName: process.env.SERVICE_COOKIE_NAME || "sync_service",
    serviceCookieTtlSeconds: parseIntSafe(process.env.SERVICE_COOKIE_TTL_SECONDS, 3600),
    logseq: {
      dataDir: logseqDataDir,
      dbPath: path.resolve(process.env.LOGSEQ_DB_PATH || path.join(logseqDataDir, "db.sqlite")),
      assetsDir: path.resolve(process.env.LOGSEQ_ASSETS_DIR || path.join(logseqDataDir, "assets")),
      maxAssetBytes: parseIntSafe(process.env.LOGSEQ_MAX_ASSET_BYTES, 100 * 1024 * 1024),
      authMode,
      allowAnonymous: parseBoolean(process.env.LOGSEQ_ALLOW_ANONYMOUS, false),
      apiToken: process.env.LOGSEQ_API_TOKEN || "",
      defaultUserId: process.env.LOGSEQ_DEFAULT_USER_ID || "local-user",
      jwtSecret: process.env.LOGSEQ_JWT_SECRET || "",
      jwtIssuer: process.env.LOGSEQ_JWT_ISSUER || "",
      jwtAudience: process.env.LOGSEQ_JWT_AUDIENCE || "",
      cognitoRegion,
      cognitoUserPoolId: cognitoPoolId,
      cognitoClientId: process.env.COGNITO_CLIENT_ID || "",
      cognitoIssuer,
      cognitoJwksUrl,
    },
    notes: {
      dataDir: notesDataDir,
      dbPath: path.resolve(process.env.NOTES_DB_PATH || path.join(notesDataDir, "db.sqlite")),
      apiToken: process.env.NOTES_API_TOKEN || "",
      allowAnonymous: parseBoolean(process.env.NOTES_ALLOW_ANONYMOUS, false),
      defaultUserId: process.env.NOTES_DEFAULT_USER_ID || "local-user",
      maxContentBytes: parseIntSafe(process.env.NOTES_MAX_CONTENT_BYTES, 5 * 1024 * 1024),
    },
  };
}
