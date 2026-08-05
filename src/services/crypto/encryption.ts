// ============================================================================
// AES-256-GCM encrypt/decrypt for WhatsApp session (auth-state) data.
// A Baileys auth-state file is equivalent to a stolen device — anyone who
// gets the plaintext can impersonate that merchant's WhatsApp number.
// Never log plaintext, never write it to disk unencrypted.
// ============================================================================

import crypto from "crypto";
import { env } from "../../config/env";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12; // recommended for GCM

function getKey(): Buffer {
  const key = Buffer.from(env.SESSION_ENCRYPTION_KEY, "base64");
  if (key.length !== 32) {
    throw new Error(
      "SESSION_ENCRYPTION_KEY must decode to exactly 32 bytes (base64-encoded AES-256 key)."
    );
  }
  return key;
}

export interface EncryptedPayload {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
}

/** Encrypts an arbitrary JS object (typically Baileys auth creds/keys). */
export function encryptJson(data: unknown): EncryptedPayload {
  const key = getKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const plaintext = Buffer.from(JSON.stringify(data), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return { ciphertext, iv, authTag };
}

/** Decrypts back into the original JS object. Throws if tampered/corrupted. */
export function decryptJson<T = unknown>(payload: EncryptedPayload): T {
  const key = getKey();
  const decipher = crypto.createDecipheriv(ALGORITHM, key, payload.iv);
  decipher.setAuthTag(payload.authTag);

  const plaintext = Buffer.concat([
    decipher.update(payload.ciphertext),
    decipher.final(), // throws crypto.AuthTagMismatch-style error if tag invalid
  ]);

  return JSON.parse(plaintext.toString("utf8")) as T;
}
