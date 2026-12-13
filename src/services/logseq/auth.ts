import type { IncomingMessage } from "node:http";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { extractBearerToken, HttpError, timingSafeEqualStr } from "../../core/http-utils.js";
import type { GatewayConfig } from "../../core/types.js";

export interface AuthenticatedUser {
  userId: string;
  email?: string;
  isAdmin: boolean;
  claims?: JWTPayload;
}

export class LogseqAuthenticator {
  private readonly jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

  constructor(
    private readonly config: GatewayConfig["logseq"],
    private readonly adminToken: string
  ) {}

  isAdminRequest(req: IncomingMessage): boolean {
    if (!this.adminToken) return false;
    const adminHeader = req.headers["x-db-sync-admin-token"] ?? req.headers["x-admin-token"];
    const raw = Array.isArray(adminHeader) ? adminHeader[0] : adminHeader;
    if (raw && timingSafeEqualStr(raw.trim(), this.adminToken)) {
      return true;
    }
    const bearer = extractBearerToken(req);
    return Boolean(bearer && timingSafeEqualStr(bearer, this.adminToken));
  }

  extractToken(req: IncomingMessage, query?: URLSearchParams): string | null {
    const bearer = extractBearerToken(req);
    if (bearer) return bearer;
    if (query) {
      const qToken = query.get("token") || query.get("access_token");
      if (qToken) return qToken.trim();
    }
    return null;
  }

  async authenticateRequest(
    req: IncomingMessage,
    query?: URLSearchParams
  ): Promise<AuthenticatedUser> {
    if (this.isAdminRequest(req)) {
      return { userId: this.config.defaultUserId || "admin", isAdmin: true };
    }
    const token = this.extractToken(req, query);
    return this.authenticateToken(token);
  }

  async authenticateToken(token: string | null): Promise<AuthenticatedUser> {
    if (token && this.adminToken && timingSafeEqualStr(token, this.adminToken)) {
      return { userId: this.config.defaultUserId || "admin", isAdmin: true };
    }

    if (this.config.authMode === "bypass") {
      if (!token) {
        if (this.config.allowAnonymous) {
          return {
            userId: this.config.defaultUserId || "local-user",
            email: "local@selfhost",
            isAdmin: false,
          };
        }
        if (this.config.apiToken) {
          throw new HttpError(401, "Missing Bearer token", "UNAUTHORIZED");
        }
        // If neither apiToken nor allowAnonymous=false blocks local selfhost, require explicit config
        throw new HttpError(
          401,
          "Authentication required (set LOGSEQ_API_TOKEN or LOGSEQ_ALLOW_ANONYMOUS=true)",
          "UNAUTHORIZED"
        );
      }

      if (this.config.apiToken && timingSafeEqualStr(token, this.config.apiToken)) {
        return {
          userId: this.config.defaultUserId || "local-user",
          email: "local@selfhost",
          isAdmin: false,
        };
      }

      if (this.config.allowAnonymous && !this.config.apiToken) {
        return {
          userId: this.config.defaultUserId || "local-user",
          email: "local@selfhost",
          isAdmin: false,
        };
      }

      throw new HttpError(401, "Invalid Bearer token", "UNAUTHORIZED");
    }

    if (!token) {
      throw new HttpError(401, "Missing JWT Bearer token", "UNAUTHORIZED");
    }

    if (this.config.authMode === "jwt") {
      return this.verifyJwt(token);
    }

    if (this.config.authMode === "cognito") {
      return this.verifyCognitoJwt(token);
    }

    throw new HttpError(500, `Unsupported LOGSEQ_AUTH_MODE: ${this.config.authMode}`, "CONFIG_ERROR");
  }

  private async verifyJwt(token: string): Promise<AuthenticatedUser> {
    try {
      let payload: JWTPayload;
      const verifyOptions = {
        ...(this.config.jwtIssuer ? { issuer: this.config.jwtIssuer } : {}),
        ...(this.config.jwtAudience ? { audience: this.config.jwtAudience } : {}),
      };

      if (this.config.jwtSecret) {
        const secretKey = new TextEncoder().encode(this.config.jwtSecret);
        const result = await jwtVerify(token, secretKey, verifyOptions);
        payload = result.payload;
      } else if (this.config.cognitoJwksUrl) {
        const jwks = this.getJwks(this.config.cognitoJwksUrl);
        const result = await jwtVerify(token, jwks, verifyOptions);
        payload = result.payload;
      } else {
        throw new HttpError(
          500,
          "LOGSEQ_JWT_SECRET or COGNITO_JWKS_URL must be configured for jwt authMode",
          "CONFIG_ERROR"
        );
      }

      const userId = String(payload.sub || payload.email || this.config.defaultUserId);
      return {
        userId,
        email: typeof payload.email === "string" ? payload.email : undefined,
        isAdmin: false,
        claims: payload,
      };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(401, "Invalid or expired JWT token", "UNAUTHORIZED");
    }
  }

  private async verifyCognitoJwt(token: string): Promise<AuthenticatedUser> {
    if (!this.config.cognitoJwksUrl) {
      throw new HttpError(
        500,
        "COGNITO_JWKS_URL or COGNITO_USER_POOL_ID must be configured for cognito authMode",
        "CONFIG_ERROR"
      );
    }

    try {
      const jwks = this.getJwks(this.config.cognitoJwksUrl);
      const { payload } = await jwtVerify(token, jwks, {
        ...(this.config.cognitoIssuer ? { issuer: this.config.cognitoIssuer } : {}),
      });

      if (this.config.cognitoClientId) {
        const clientIdClaim =
          typeof payload.client_id === "string"
            ? payload.client_id
            : typeof payload.aud === "string"
              ? payload.aud
              : Array.isArray(payload.aud)
                ? payload.aud[0]
                : undefined;

        if (clientIdClaim && clientIdClaim !== this.config.cognitoClientId) {
          throw new HttpError(401, "Token client_id/audience mismatch", "UNAUTHORIZED");
        }
      }

      const userId = String(
        payload.sub || payload["cognito:username"] || payload.email || this.config.defaultUserId
      );
      return {
        userId,
        email: typeof payload.email === "string" ? payload.email : undefined,
        isAdmin: false,
        claims: payload,
      };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(401, "Invalid or expired Cognito token", "UNAUTHORIZED");
    }
  }

  private getJwks(jwksUrl: string): ReturnType<typeof createRemoteJWKSet> {
    let jwks = this.jwksCache.get(jwksUrl);
    if (!jwks) {
      jwks = createRemoteJWKSet(new URL(jwksUrl));
      this.jwksCache.set(jwksUrl, jwks);
    }
    return jwks;
  }
}
