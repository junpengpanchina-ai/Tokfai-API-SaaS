import { createHmac, timingSafeEqual } from "node:crypto";

import { env } from "../env.js";

/**
 * HMAC-SHA256(pepper, secret) -> lowercase hex.
 * The raw secret is never persisted. Pepper shorter than 32 chars is rejected
 * so a recovery job cannot silently hash with an empty pepper.
 */
export function hashSecretWithPepper(secret: string, pepper: string): string {
  if (pepper.length < 32) {
    throw new Error("TOKEN_PEPPER must be at least 32 chars");
  }
  return createHmac("sha256", pepper).update(secret).digest("hex");
}

/**
 * HMAC-SHA256(TOKEN_PEPPER, secret) -> lowercase hex.
 *
 * Used to hash API key secret material before storing it in `api_keys.hash`.
 */
export function hashSecret(secret: string): string {
  return hashSecretWithPepper(secret, env.TOKEN_PEPPER);
}

/**
 * Constant-time comparison of two hex strings of the same length.
 * Returns false (without throwing) for length mismatch.
 */
export function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

