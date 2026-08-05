// ============================================================================
// JWT Authentication Middleware
// Verifies Bearer token (or HttpOnly cookie), extracts { merchantId, role },
// and attaches it to req.auth. Every WhatsApp route sits behind this.
// ============================================================================

import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { env } from "../config/env";
import { Role } from "@prisma/client";
import { AuthClaims } from "../types/express";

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
  return null;
}

export function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  const token = extractToken(req);

  if (!token) {
    res.status(401).json({ error: "Missing authentication token." });
    return;
  }

  try {
    const decoded = jwt.verify(token, env.JWT_SECRET) as JwtPayload;

    if (!decoded.merchantId || !decoded.role) {
      res.status(401).json({ error: "Malformed token claims." });
      return;
    }

    const claims: AuthClaims = { merchantId: decoded.merchantId, role: decoded.role };
    req.auth = claims;
    next();
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      res.status(401).json({ error: "Token expired." });
      return;
    }
    res.status(401).json({ error: "Invalid token." });
  }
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
