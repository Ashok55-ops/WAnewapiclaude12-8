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

  // JWT
  JWT_SECRET: required("JWT_SECRET"), // min 32 bytes recommended, rotate periodically
  JWT_EXPIRES_IN: optional("JWT_EXPIRES_IN", "1d"),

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

  SESSIONS_DIR: optional("SESSIONS_DIR", "./sessions"),
};
