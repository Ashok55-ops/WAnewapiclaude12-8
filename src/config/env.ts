// ============================================================================
// Centralized, validated environment config.
// Fail fast at boot if a required secret is missing — never fall back to a
// silent default for anything security-sensitive (JWT secret, encryption key).
// ============================================================================

import "dotenv/config";

function required(key: string): string {
  const value = process.env[key];
  if (!value || value.trim().length === 0) {
    // eslint-disable-next-line no-console
    console.error(`[FATAL] Missing required env var: ${key}`);
    process.exit(1);
  }
  return value;
}

function optional(key: string, fallback: string): string {
  return process.env[key] ?? fallback;
}

export const env = {
  NODE_ENV: optional("NODE_ENV", "development"),
  PORT: parseInt(optional("PORT", "4000"), 10),

  DATABASE_URL: required("DATABASE_URL"),
  REDIS_URL: required("REDIS_URL"),

  // JWT — this is now the ACCESS token (short-lived by design once you
  // adopt refresh tokens below). Default kept at 1d for backward-compat
  // with .env files from before refresh tokens existed; safe to shorten to
  // something like "15m" now — POST /auth/refresh exists to renew it
  // without forcing a re-login.
  JWT_SECRET: required("JWT_SECRET"), // min 32 bytes recommended, rotate periodically
  JWT_EXPIRES_IN: optional("JWT_EXPIRES_IN", "1d"),

  // How long a refresh token stays valid before the merchant must log in
  // again from scratch. Rotated (reissued) on every use, so an active user
  // never actually hits this — it's the "stay logged in for N days of
  // inactivity" window.
  REFRESH_TOKEN_EXPIRES_DAYS: parseInt(optional("REFRESH_TOKEN_EXPIRES_DAYS", "30"), 10),

  // AES-256-GCM key for encrypting Baileys auth-state at rest.
  // Must be exactly 32 bytes when base64-decoded. Generate with:
  //   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
  SESSION_ENCRYPTION_KEY: required("SESSION_ENCRYPTION_KEY"),

  // Anti-ban tuning — see src/services/queue/message-queue.ts
  TRANSACTIONAL_DELAY_MIN_MS: parseInt(optional("TRANSACTIONAL_DELAY_MIN_MS", "2000"), 10),
  TRANSACTIONAL_DELAY_MAX_MS: parseInt(optional("TRANSACTIONAL_DELAY_MAX_MS", "5000"), 10),
  PROMOTIONAL_DELAY_MIN_MS: parseInt(optional("PROMOTIONAL_DELAY_MIN_MS", "8000"), 10),
  PROMOTIONAL_DELAY_MAX_MS: parseInt(optional("PROMOTIONAL_DELAY_MAX_MS", "20000"), 10),
  PROMOTIONAL_HOURLY_CAP_PER_MERCHANT: parseInt(
    optional("PROMOTIONAL_HOURLY_CAP_PER_MERCHANT", "50"),
    10
  ),

  // How many DIFFERENT merchants' sends can be in-flight at once. This does
  // NOT let a single merchant's messages send faster or closer together —
  // a per-merchant lock in message-queue.ts still guarantees one number is
  // never sent to twice simultaneously. This only controls cross-merchant
  // parallelism, i.e. how many independent WhatsApp numbers this process
  // can be actively sending on at the same moment.
  SEND_WORKER_CONCURRENCY: parseInt(optional("SEND_WORKER_CONCURRENCY", "5"), 10),

  SESSIONS_DIR: optional("SESSIONS_DIR", "./sessions"),

  // Used to build public URLs for inbound media (images/documents customers
  // send us) — set this to your real domain in production. Defaults to
  // localhost for local dev, matching how outbound upload URLs are built
  // from req.protocol/req.get('host') in the controller.
  PUBLIC_BASE_URL: optional("PUBLIC_BASE_URL", `http://localhost:${optional("PORT", "4000")}`),

  // Private storage for the standalone Media API (POST /api/v1/media/upload)
  // — deliberately OUTSIDE /public, so files are only reachable through the
  // authenticated GET /api/v1/media/:id endpoint, never by guessing a URL.
  MEDIA_STORAGE_DIR: optional("MEDIA_STORAGE_DIR", "./storage/media"),
};
