// ============================================================================
// Authentication Middleware — supports TWO credential types on the same
// routes, auto-detected from the Authorization header:
//
//  1. JWT (short-lived, from /auth/login) — for the browser dashboard.
//  2. API Key (long-lived, "aops_live_...", from /api/v1/api-keys) — for a
//     merchant's own CRM backend calling this gateway server-to-server,
//     without needing to log in / refresh tokens. This is the same pattern
//     ultramsg/Twilio/etc. use ("instance_id + token").
//
// Both attach the same req.auth = { merchantId, role } shape, so every
// downstream controller and tenant.middleware.ts work identically regardless
// of which credential type was used.
// ============================================================================

import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { env } from "../config/env";
import { Role } from "@prisma/client";
import { AuthClaims } from "../types/express";
import { prisma } from "../config/prisma";
import { hashApiKey, looksLikeApiKey } from "../utils/api-key";
import { withMerchantContext } from "../config/tenant-context";

interface JwtPayload {
  merchantId: string;
  role: Role;
  iat?: number;
  exp?: number;
}

function extractToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (header && header.startsWith("Bearer ")) {
    return header.slice("Bearer ".length).trim();
  }
  // Fallback: HttpOnly cookie named "token" (set at login).
  const cookieToken = (req as any).cookies?.token;
  if (cookieToken) return cookieToken;
  // Fallback: ?access_token= query param — needed for contexts that can't
  // set a custom header, like an <img src="..."> tag pointing at
  // GET /api/v1/media/:id. Same credential, same trust level as the header.
  const queryToken = req.query?.access_token;
  if (typeof queryToken === "string" && queryToken.length > 0) return queryToken;
  return null;
}

async function tryApiKeyAuth(rawKey: string): Promise<AuthClaims | null> {
  // INTENTIONALLY UNSCOPED (raw prisma, not withMerchantContext): at this
  // point we don't yet know which merchant the key belongs to — that's
  // exactly what this lookup determines. This mirrors auth.controller's
  // login-by-email, which is the same kind of "find the tenant" query that
  // can't be pre-scoped to a tenant. The api_keys table has RLS enabled for
  // all OTHER access patterns (listing/revoking within an authenticated
  // request) — this is the one deliberate, documented exception.
  const keyHash = hashApiKey(rawKey);
  const record = await prisma.apiKey.findUnique({ where: { keyHash } });

  if (!record || !record.isActive || record.revokedAt) {
    return null;
  }

  const merchant = await prisma.merchant.findUnique({ where: { id: record.merchantId } });
  if (!merchant || !merchant.isActive) {
    return null;
  }

  // Fire-and-forget lastUsedAt bump — scoped now that we know the merchantId.
  withMerchantContext(record.merchantId, (tx) =>
    tx.apiKey.update({ where: { id: record.id }, data: { lastUsedAt: new Date() } })
  ).catch(() => void 0);

  return { merchantId: record.merchantId, role: merchant.role, via: "apiKey" };
}

export async function authMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const token = extractToken(req);

    if (!token) {
      res.status(401).json({ error: "Missing authentication token." });
      return;
    }

    // API keys have a recognizable prefix and are never valid JWTs (no dots),
    // so we can branch cheaply without trying-and-failing JWT verification first.
    if (looksLikeApiKey(token)) {
      const claims = await tryApiKeyAuth(token);
      if (!claims) {
        res.status(401).json({ error: "Invalid or revoked API key." });
        return;
      }
      req.auth = claims;
      next();
      return;
    }

    const decoded = jwt.verify(token, env.JWT_SECRET) as JwtPayload;

    if (!decoded.merchantId || !decoded.role) {
      res.status(401).json({ error: "Malformed token claims." });
      return;
    }

    const claims: AuthClaims = { merchantId: decoded.merchantId, role: decoded.role, via: "jwt" };
    req.auth = claims;
    next();
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      res.status(401).json({ error: "Token expired." });
      return;
    }
    if (err instanceof jwt.JsonWebTokenError) {
      res.status(401).json({ error: "Invalid token." });
      return;
    }
    // Anything else (e.g. a DB error during API-key lookup) — don't leak
    // internals, but do respond rather than letting the request hang.
    // eslint-disable-next-line no-console
    console.error("[authMiddleware] unexpected error:", err);
    res.status(500).json({ error: "Authentication check failed." });
  }
}

/**
 * Guard for actions too sensitive to allow via API key (e.g. minting a new
 * API key) — requires a real JWT session, blocking a leaked API key from
 * being used to escalate into more/longer-lived credentials.
 */
export function requireJwtAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.auth?.via !== "jwt") {
    res.status(403).json({ error: "This action requires a logged-in session, not an API key." });
    return;
  }
  next();
}

/**
 * Role guard factory — use after authMiddleware.
 * e.g. router.delete('/logout', authMiddleware, requireRole('MERCHANT_ADMIN'), handler)
 */
export function requireRole(...allowed: Role[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.auth) {
      res.status(401).json({ error: "Unauthenticated." });
      return;
    }
    if (!allowed.includes(req.auth.role)) {
      res.status(403).json({ error: "Insufficient permissions for this action." });
      return;
    }
    next();
  };
}

/** Signs a new JWT for a merchant. Call this from your login/auth flow. */
export function signMerchantToken(merchantId: string, role: Role): string {
  return jwt.sign({ merchantId, role }, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN,
  } as jwt.SignOptions);
}
