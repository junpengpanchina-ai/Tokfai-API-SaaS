import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

import { ApiError } from "../errors.js";
import { env } from "../env.js";
import { log } from "../logger.js";

const VERSION = "v1";
const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const MIN_SECRET_CHARS = 32;

export function isKeyEncryptionConfigured(): boolean {
  const secret = env.TOKFAI_KEY_ENCRYPTION_SECRET;
  return Boolean(secret && secret.length >= MIN_SECRET_CHARS);
}

export type SecretDecryptFailure =
  | "encryption_not_configured"
  | "malformed"
  | "authentication_failed";

export type SecretDecryptResult =
  | { ok: true; plaintext: string }
  | { ok: false; reason: SecretDecryptFailure };

export function deriveEncryptionKey(secretMaterial: string): Buffer | null {
  if (!secretMaterial || secretMaterial.length < MIN_SECRET_CHARS) return null;
  return createHash("sha256").update(secretMaterial).digest();
}

function encryptionKey(): Buffer {
  const derived = deriveEncryptionKey(env.TOKFAI_KEY_ENCRYPTION_SECRET ?? "");
  if (!derived) {
    log.error("key_encryption_config_error", {
      status: 500,
      code: "key_encryption_config_error",
      message: "Key encryption is not configured.",
    });
    throw ApiError.internal(
      "TOKFAI_KEY_ENCRYPTION_SECRET is missing or too short.",
      "missing_key_encryption_secret"
    );
  }
  return derived;
}

function encryptWithAesKey(secret: string, key: Buffer): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(secret, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    VERSION,
    iv.toString("hex"),
    tag.toString("hex"),
    ciphertext.toString("hex"),
  ].join(":");
}

export function decryptWithAesKey(
  encrypted: string,
  key: Buffer
): SecretDecryptResult {
  const parts = encrypted.split(":");
  if (parts.length !== 4) {
    return { ok: false, reason: "malformed" };
  }
  const [version, ivHex, tagHex, ciphertextHex] = parts;
  if (
    version !== VERSION ||
    !ivHex ||
    !tagHex ||
    !ciphertextHex ||
    !/^[0-9a-f]+$/i.test(ivHex) ||
    !/^[0-9a-f]+$/i.test(tagHex) ||
    !/^[0-9a-f]+$/i.test(ciphertextHex) ||
    ivHex.length !== IV_BYTES * 2 ||
    tagHex.length !== 32
  ) {
    return { ok: false, reason: "malformed" };
  }

  try {
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(ciphertextHex, "hex")),
      decipher.final(),
    ]).toString("utf8");
    return { ok: true, plaintext };
  } catch {
    return { ok: false, reason: "authentication_failed" };
  }
}

/** Decrypt with an explicit secret. Does not throw and does not log the plaintext. */
export function decryptSecretWithMaterial(
  encrypted: string,
  secretMaterial: string
): SecretDecryptResult {
  const key = deriveEncryptionKey(secretMaterial);
  if (!key) return { ok: false, reason: "encryption_not_configured" };
  return decryptWithAesKey(encrypted, key);
}

/** Encrypt with an explicit secret. Returns null when the secret is too short. */
export function encryptSecretWithMaterial(
  secret: string,
  secretMaterial: string
): string | null {
  const key = deriveEncryptionKey(secretMaterial);
  if (!key) return null;
  return encryptWithAesKey(secret, key);
}

/** Returns null when encryption is not configured — key auth still works via hash. */
export function encryptSecretIfConfigured(secret: string): string | null {
  if (!isKeyEncryptionConfigured()) return null;
  return encryptSecret(secret);
}

export function encryptSecret(secret: string): string {
  return encryptWithAesKey(secret, encryptionKey());
}

/**
 * Channel-store helper. Customer reveal must not use this: a failure here is
 * always HTTP 500 "Internal error." Reveal uses decryptSecretWithMaterial and
 * maps the failure to a 4xx business error.
 */
export function decryptSecret(encrypted: string): string {
  const result = decryptWithAesKey(encrypted, encryptionKey());
  if (!result.ok) {
    throw ApiError.internal(
      result.reason === "malformed"
        ? "Invalid encrypted key format."
        : "Failed to decrypt API key.",
      "key_decrypt_failed"
    );
  }
  return result.plaintext;
}
