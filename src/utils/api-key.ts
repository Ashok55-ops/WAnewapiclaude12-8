// ============================================================================
// API Key generation/hashing.
//
// Format: aops_live_<32 random hex chars>  (e.g. aops_live_9f3a1c...)
// We store only sha256(rawKey) in the DB — never the raw key itself. This
// mirrors Stripe/GitHub/etc: the merchant sees the raw key exactly once, at
// creation time, and must copy it then — we cannot show it again later.
// ============================================================================

import crypto from "crypto";

const KEY_PREFIX = "aops_live_";

export interface GeneratedApiKey {
  rawKey: string;     // shown to the merchant ONCE, never stored
  keyPrefix: string;  // first 8 chars after the prefix, safe to store/display
  keyHash: string;    // sha256(rawKey) — what actually gets stored and checked
}

export function generateApiKey(): GeneratedApiKey {
  const randomPart = crypto.randomBytes(24).toString("hex"); // 48 hex chars
  const rawKey = KEY_PREFIX + randomPart;
  return {
    rawKey,
    keyPrefix: rawKey.slice(0, KEY_PREFIX.length + 8),
    keyHash: hashApiKey(rawKey),
  };
}

export function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey).digest("hex");
}

export function looksLikeApiKey(value: string): boolean {
  return value.startsWith(KEY_PREFIX);
}
