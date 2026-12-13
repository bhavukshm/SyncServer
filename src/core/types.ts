import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Request, Response } from "express";

export type ServiceResolutionSource = "query" | "header" | "cookie" | "path";

export interface ServiceContext {
  service: string;
  subPath: string;
  query: URLSearchParams;
  source: ServiceResolutionSource;
  rawUrl: string;
}

export interface HealthStatus {
  service: string;
  status: "ok" | "degraded" | "error";
  details?: Record<string, unknown>;
  timestamp: string;
}

export interface BackupResult {
  service: string;
  ok: boolean;
  backupDir?: string;
  files?: string[];
  durationMs: number;
  error?: string;
}

export interface ServiceAdapter {
  readonly name: string;
  init(): Promise<void> | void;
  handleHttp(req: Request, res: Response): Promise<void> | void;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> | void;
  healthCheck(): Promise<HealthStatus> | HealthStatus;
  backup(targetDir?: string): Promise<BackupResult> | BackupResult;
  shutdown?(): Promise<void> | void;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogseqAuthMode = "bypass" | "jwt" | "cognito";

export interface GatewayConfig {
  nodeEnv: string;
  host: string;
  port: number;
  baseUrl: string;
  trustProxy: boolean;
  logLevel: LogLevel;
  enabledServices: string[];
  dataDir: string;
  adminToken: string;
  enableServiceCookie: boolean;
  serviceCookieName: string;
  serviceCookieTtlSeconds: number;
  logseq: {
    dataDir: string;
    dbPath: string;
    assetsDir: string;
    maxAssetBytes: number;
    authMode: LogseqAuthMode;
    allowAnonymous: boolean;
    apiToken: string;
    defaultUserId: string;
    jwtSecret: string;
    jwtIssuer: string;
    jwtAudience: string;
    cognitoRegion: string;
    cognitoUserPoolId: string;
    cognitoClientId: string;
    cognitoIssuer: string;
    cognitoJwksUrl: string;
  };
  notes: {
    dataDir: string;
    dbPath: string;
    apiToken: string;
    allowAnonymous: boolean;
    defaultUserId: string;
    maxContentBytes: number;
  };
}

declare global {
  namespace Express {
    interface Request {
      syncContext?: ServiceContext;
    }
  }
}

export interface GatewayIncomingMessage extends IncomingMessage {
  syncContext?: ServiceContext;
}
