// ============================================================================
// Auth Controller — register/login (issue access + refresh token pair),
// refresh (rotate), and logout (revoke).
// ============================================================================

import { Request, Response } from "express";
import bcrypt from "bcrypt";
import { z } from "zod";
import { prisma } from "../config/prisma";
import { withMerchantContext } from "../config/tenant-context";
import { signMerchantToken } from "../middleware/auth.middleware";
import { env } from "../config/env";
import { generateRefreshToken, hashRefreshToken } from "../utils/refresh-token";

const BCRYPT_ROUNDS = 12;

async function issueTokenPair(merchantId: string, role: import("@prisma/client").Role) {
  const token = signMerchantToken(merchantId, role);
  const { rawToken, tokenHash } = generateRefreshToken();
  const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_EXPIRES_DAYS * 24 * 60 * 60 * 1000);

  await withMerchantContext(merchantId, (tx) =>
    tx.refreshToken.create({ data: { merchantId, tokenHash, expiresAt } })
  );

  return { token, refreshToken: rawToken };
}

// ----------------------------------------------------------------------------
// POST /api/v1/auth/register
// ----------------------------------------------------------------------------
const registerSchema = z.object({
  name: z.string().min(2),
  email: z.string().email(),
  password: z.string().min(8, "Password must be at least 8 characters"),
  phone: z.string().optional(),
});

export async function register(req: Request, res: Response): Promise<void> {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }
  const { name, email, password, phone } = parsed.data;

  const existing = await prisma.merchant.findUnique({ where: { email } });
  if (existing) {
    res.status(409).json({ error: "An account with this email already exists." });
    return;
  }

  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

  const merchant = await prisma.merchant.create({
    data: { name, email, passwordHash, phone, role: "MERCHANT_ADMIN" },
  });

  const { token, refreshToken } = await issueTokenPair(merchant.id, merchant.role);

  res.status(201).json({
    token,
    refreshToken,
    merchant: { id: merchant.id, name: merchant.name, email: merchant.email, role: merchant.role },
  });
}

// ----------------------------------------------------------------------------
// POST /api/v1/auth/login
// ----------------------------------------------------------------------------
const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export async function login(req: Request, res: Response): Promise<void> {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload" });
    return;
  }
  const { email, password } = parsed.data;

  const merchant = await prisma.merchant.findUnique({ where: { email } });

  // Deliberately generic error for both "no such user" and "wrong password" —
  // distinguishing them lets an attacker enumerate registered emails.
  const invalidMsg = "Invalid email or password.";

  if (!merchant || !merchant.isActive || !merchant.passwordHash) {
    res.status(401).json({ error: invalidMsg });
    return;
  }

  const valid = await bcrypt.compare(password, merchant.passwordHash);
  if (!valid) {
    res.status(401).json({ error: invalidMsg });
    return;
  }

  const { token, refreshToken } = await issueTokenPair(merchant.id, merchant.role);

  res.json({
    token,
    refreshToken,
    merchant: { id: merchant.id, name: merchant.name, email: merchant.email, role: merchant.role },
  });
}

// ----------------------------------------------------------------------------
// POST /api/v1/auth/refresh
// Exchanges a valid, unexpired, unrevoked refresh token for a NEW access
// token — and ROTATES the refresh token (old one revoked, new one issued).
// Rotation means a stolen-and-reused-later refresh token stops working the
// moment the legitimate client refreshes first.
// ----------------------------------------------------------------------------
const refreshSchema = z.object({
  refreshToken: z.string().min(1),
});

export async function refresh(req: Request, res: Response): Promise<void> {
  const parsed = refreshSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload" });
    return;
  }

  // INTENTIONALLY UNSCOPED lookup (raw prisma) — same bootstrap reason as
  // API-key auth: we don't know the merchant until this hash lookup tells us.
  const tokenHash = hashRefreshToken(parsed.data.refreshToken);
  const record = await prisma.refreshToken.findUnique({ where: { tokenHash } });

  const invalidMsg = "Invalid or expired refresh token.";
  if (!record || record.revokedAt || record.expiresAt < new Date()) {
    res.status(401).json({ error: invalidMsg });
    return;
  }

  const merchant = await prisma.merchant.findUnique({ where: { id: record.merchantId } });
  if (!merchant || !merchant.isActive) {
    res.status(401).json({ error: invalidMsg });
    return;
  }

  // Rotate: revoke the used one, issue a fresh pair.
  await withMerchantContext(merchant.id, (tx) =>
    tx.refreshToken.update({ where: { id: record.id }, data: { revokedAt: new Date() } })
  );
  const { token, refreshToken } = await issueTokenPair(merchant.id, merchant.role);

  res.json({ token, refreshToken });
}

// ----------------------------------------------------------------------------
// POST /api/v1/auth/logout
// Revokes ONE refresh token (the current session's). The already-issued
// access token remains valid until its own short expiry lapses — that's an
// accepted tradeoff of stateless JWTs; shortening JWT_EXPIRES_IN reduces
// this window if it matters for your use case.
// ----------------------------------------------------------------------------
export async function logout(req: Request, res: Response): Promise<void> {
  const parsed = refreshSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload" });
    return;
  }

  const tokenHash = hashRefreshToken(parsed.data.refreshToken);
  // Unscoped for the same reason as refresh() — merchant isn't known until
  // this lookup. updateMany so a not-found token doesn't error, just no-ops.
  await prisma.refreshToken.updateMany({
    where: { tokenHash, revokedAt: null },
    data: { revokedAt: new Date() },
  });

  res.json({ loggedOut: true });
}
