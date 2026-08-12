// ============================================================================
// Refresh token generation/hashing — same sha256-hash-only-stored pattern
// as api-key.ts. A refresh token's only job is to mint new short-lived
// access tokens without forcing a full re-login.
// ============================================================================

import crypto from "crypto";

export interface GeneratedRefreshToken {
  rawToken: string;  // given to the client, never stored
  tokenHash: string; // sha256(rawToken) — what's actually stored
}

export function generateRefreshToken(): GeneratedRefreshToken {
  const rawToken = "aops_rt_" + crypto.randomBytes(32).toString("hex");
  return { rawToken, tokenHash: hashRefreshToken(rawToken) };
}

export function hashRefreshToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}
