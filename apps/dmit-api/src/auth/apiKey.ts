import { randomBytes } from "node:crypto";

import { ApiError } from "../errors.js";
import { log } from "../logger.js";
import { supabaseAdmin } from "../supabase.js";
import type { ApiKeyRow } from "../types.js";
import { hashSecret, safeEqualHex } from "./hash.js";

/**
 * sk-tokfai key format:
 *   sk-tokfai_<48 lowercase hex chars>
 *
 * The full plaintext key is never stored; only HMAC-SHA256(TOKEN_PEPPER,
 * fullKey) hex lives in `api_keys.hash`. `key_id` remains an internal field
 * for DB compatibility and legacy fallback lookup.
 */

const PREFIX = "sk-tokfai_";
const LEGACY_PREFIX = "sk-tokfai-";
const LEGACY_SEPARATOR = ".";
const RANDOM_BYTES = 24; // -> 48 lowercase hex chars
const KEY_ID_HEX_CHARS = 12; // 48 bits, matching the old lookup entropy
const DISPLAY_PREFIX_CHARS = 22;

const RANDOM_HEX_PATTERN = /^[0-9a-f]{48}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type ApiKeyAuthRow = Omit<ApiKeyRow, "encrypted_secret">;

export interface NewApiKeyMaterial {
  /** Full secret shown to the user once. */
  fullKey: string;
  /** Public lookup id derived from the random key material. */
  keyId: string;
  /** Display prefix, e.g. "sk-tokfai_6b7f1e7a...". */
  prefix: string;
  /** HMAC hex, suitable for inserting into api_keys.hash. */
  hash: string;
}

export function generateApiKey(): NewApiKeyMaterial {
  const secret = `${PREFIX}${randomBytes(RANDOM_BYTES).toString("hex")}`;
  const keyId = secret.slice(PREFIX.length, PREFIX.length + KEY_ID_HEX_CHARS);
  const prefix = `${secret.slice(0, DISPLAY_PREFIX_CHARS)}...`;
  return {
    fullKey: secret,
    keyId,
    prefix,
    hash: hashSecret(secret),
  };
}

export function isValidApiKeyFormat(raw: string): boolean {
  if (!raw.startsWith(PREFIX)) return false;
  const randomHex = raw.slice(PREFIX.length);
  return RANDOM_HEX_PATTERN.test(randomHex);
}

export interface PresentedApiKey {
  format: "modern" | "legacy";
  keyId: string;
  /**
   * Material covered by HMAC-SHA256(TOKEN_PEPPER, …).
   * Modern keys hash the full token. Legacy keys hash only the secret half,
   * matching verifyLegacyApiKey.
   */
  hashMaterial: string;
  fullKey: string;
}

export function identifyPresentedApiKey(raw: string): PresentedApiKey | null {
  if (isValidApiKeyFormat(raw)) {
    return {
      format: "modern",
      keyId: raw.slice(PREFIX.length, PREFIX.length + KEY_ID_HEX_CHARS),
      hashMaterial: raw,
      fullKey: raw,
    };
  }
  const legacy = parseLegacyApiKey(raw);
  if (!legacy) return null;
  if (/\s/.test(legacy.keyId) || /\s/.test(legacy.secret)) return null;
  return {
    format: "legacy",
    keyId: legacy.keyId,
    hashMaterial: legacy.secret,
    fullKey: raw,
  };
}

export type PresentedKeyRejection =
  | "empty"
  | "surrounding_whitespace"
  | "internal_whitespace"
  | "quoted"
  | "uppercase_hex"
  | "ellipsis"
  | "not_a_key";

/**
 * Format classification uses the raw string. It does not trim, unquote,
 * or change letter case. A later hash mismatch is a separate result.
 */
export function classifyPresentedKey(
  raw: string
):
  | { ok: true; presented: PresentedApiKey }
  | { ok: false; reason: PresentedKeyRejection } {
  if (raw.length === 0) return { ok: false, reason: "empty" };
  if (raw !== raw.trim()) return { ok: false, reason: "surrounding_whitespace" };
  if (raw.includes("...") || raw.includes("…")) {
    return { ok: false, reason: "ellipsis" };
  }
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'")) ||
    (raw.startsWith("`") && raw.endsWith("`"))
  ) {
    return { ok: false, reason: "quoted" };
  }
  if (/\s/.test(raw)) return { ok: false, reason: "internal_whitespace" };
  if (
    raw.startsWith(PREFIX) &&
    /^[0-9A-F]+$/.test(raw.slice(PREFIX.length)) &&
    /[A-F]/.test(raw.slice(PREFIX.length))
  ) {
    return { ok: false, reason: "uppercase_hex" };
  }
  const presented = identifyPresentedApiKey(raw);
  if (!presented) return { ok: false, reason: "not_a_key" };
  return { ok: true, presented };
}

/**
 * Consistency check only. A stored prefix match does not prove the caller
 * holds the original credential; the remaining secret bytes still have to
 * match a hash or a decrypted ciphertext.
 *
 * Accepts the current 22-character display and the historical 18-character
 * display (`secret.slice(0, 18) + "..."`).
 */
export function storedPrefixMatchesFullKey(
  fullKey: string,
  storedPrefix: string
): boolean {
  const presented = identifyPresentedApiKey(fullKey);
  if (!presented) return false;
  const stored = storedPrefix;
  if (!stored || stored === presented.keyId) return false;

  if (presented.format === "legacy") {
    const canonical = `${LEGACY_PREFIX}${presented.keyId}`;
    if (stored === canonical) return true;
  }

  if (!stored.endsWith("...")) return false;
  const visible = stored.slice(0, -3);
  if (visible.length < 18 || visible.length >= fullKey.length) return false;
  const scheme = presented.format === "legacy" ? LEGACY_PREFIX : PREFIX;
  if (!visible.startsWith(scheme)) return false;
  return fullKey.startsWith(visible);
}

export function maskTokenPrefix(rawToken: string): string {
  if (!rawToken) return "(empty)";
  if (rawToken.length <= 14) return `${rawToken.slice(0, 6)}…`;
  return `${rawToken.slice(0, 14)}…`;
}

export function maskApiKeyId(id: string): string {
  if (!id) return "(empty)";
  if (UUID_RE.test(id)) return `${id.slice(0, 8)}…`;
  if (id.length <= 8) return `${id.slice(0, 4)}…`;
  return `${id.slice(0, 6)}…`;
}

interface LegacyParsedKey {
  keyId: string;
  secret: string;
}

function parseLegacyApiKey(raw: string): LegacyParsedKey | null {
  if (!raw.startsWith(LEGACY_PREFIX)) return null;
  const rest = raw.slice(LEGACY_PREFIX.length);
  const sepIdx = rest.indexOf(LEGACY_SEPARATOR);
  if (sepIdx <= 0 || sepIdx === rest.length - 1) return null;
  const keyId = rest.slice(0, sepIdx);
  const secret = rest.slice(sepIdx + 1);
  if (!keyId || !secret) return null;
  return { keyId, secret };
}

function deriveKeyIdFromModernToken(rawToken: string): string | null {
  if (!isValidApiKeyFormat(rawToken)) return null;
  return rawToken.slice(PREFIX.length, PREFIX.length + KEY_ID_HEX_CHARS);
}

async function fetchActiveKeyByHash(
  candidate: string
): Promise<ApiKeyAuthRow | null> {
  const primary = await supabaseAdmin()
    .from("api_keys")
    .select<string, ApiKeyAuthRow>(
      "id, user_id, name, key_id, prefix, hash, tenant_id, created_at, last_used_at, revoked_at"
    )
    .eq("hash", candidate)
    .maybeSingle();

  if (!primary.error) {
    return primary.data;
  }

  const msg = primary.error.message.toLowerCase();
  if (!(msg.includes("tenant_id") && msg.includes("does not exist"))) {
    throw ApiError.internal(
      `Key lookup failed: ${primary.error.message}`,
      "key_lookup_failed"
    );
  }

  const { data, error } = await supabaseAdmin()
    .from("api_keys")
    .select<string, ApiKeyAuthRow>(
      "id, user_id, name, key_id, prefix, hash, created_at, last_used_at, revoked_at"
    )
    .eq("hash", candidate)
    .maybeSingle();

  if (error) {
    throw ApiError.internal(
      `Key lookup failed: ${error.message}`,
      "key_lookup_failed"
    );
  }
  return data;
}

async function fetchActiveKeyByKeyId(
  keyId: string
): Promise<ApiKeyAuthRow | null> {
  const primary = await supabaseAdmin()
    .from("api_keys")
    .select<string, ApiKeyAuthRow>(
      "id, user_id, name, key_id, prefix, hash, tenant_id, created_at, last_used_at, revoked_at"
    )
    .eq("key_id", keyId)
    .is("revoked_at", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!primary.error) {
    return primary.data;
  }

  const msg = primary.error.message.toLowerCase();
  if (!(msg.includes("tenant_id") && msg.includes("does not exist"))) {
    throw ApiError.internal(
      `Key lookup failed: ${primary.error.message}`,
      "key_lookup_failed"
    );
  }

  const { data, error } = await supabaseAdmin()
    .from("api_keys")
    .select<string, ApiKeyAuthRow>(
      "id, user_id, name, key_id, prefix, hash, created_at, last_used_at, revoked_at"
    )
    .eq("key_id", keyId)
    .is("revoked_at", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw ApiError.internal(
      `Key lookup failed: ${error.message}`,
      "key_lookup_failed"
    );
  }
  return data;
}

function logInvalidToken(rawToken: string, lookup: "hash" | "key_id" | "legacy") {
  log.warn("invalid_token", {
    code: "invalid_token",
    tokenPrefix: maskTokenPrefix(rawToken),
    message: `API key ${lookup} lookup miss.`,
  });
}

function touchLastUsedAt(rowId: string): void {
  void supabaseAdmin()
    .from("api_keys")
    .update({ last_used_at: new Date().toISOString() })
    .eq("id", rowId)
    .then(() => {
      /* swallow */
    });
}

/**
 * Final auth decision after a row has been loaded. Hash mismatch and a missing
 * row are the same client result. Revocation is reported only when the hash
 * matches, so a pepper mismatch cannot be used to probe revoked rows.
 */
export function authDecisionForPresentedHash(
  presentedHash: string,
  row: { hash: string; revoked_at: string | null } | null
): "accept" | "invalid_token" | "key_revoked" {
  if (!row || !safeEqualHex(presentedHash, row.hash)) return "invalid_token";
  if (row.revoked_at) return "key_revoked";
  return "accept";
}

function rejectPresentedKey(
  decision: "invalid_token" | "key_revoked",
  rawToken: string,
  lookup: "hash" | "key_id" | "legacy"
): never {
  if (decision === "key_revoked") {
    throw ApiError.unauthorized("API key has been revoked.", "key_revoked");
  }
  logInvalidToken(rawToken, lookup);
  throw ApiError.unauthorized("API key not recognised.", "invalid_token");
}

function toVerifiedApiKey(data: ApiKeyAuthRow): VerifiedApiKey {
  return {
    apiKeyId: data.id,
    userId: data.user_id,
    name: data.name,
    keyId: data.key_id,
    prefix: data.prefix,
    tenantId: data.tenant_id ?? null,
  };
}

export interface VerifiedApiKey {
  apiKeyId: string;
  userId: string;
  name: string;
  keyId: string;
  prefix: string;
  tenantId: string | null;
}

async function verifyModernApiKey(rawToken: string): Promise<VerifiedApiKey> {
  const candidate = hashSecret(rawToken);
  let data = await fetchActiveKeyByHash(candidate);

  if (!data) {
    const keyId = deriveKeyIdFromModernToken(rawToken);
    if (keyId) {
      const byKeyId = await fetchActiveKeyByKeyId(keyId);
      if (byKeyId && safeEqualHex(candidate, byKeyId.hash)) {
        data = byKeyId;
      }
    }
  }

  const decision = authDecisionForPresentedHash(candidate, data);
  if (decision !== "accept") {
    rejectPresentedKey(decision, rawToken, "hash");
  }

  touchLastUsedAt(data!.id);
  return toVerifiedApiKey(data!);
}

async function verifyLegacyApiKey(rawToken: string): Promise<VerifiedApiKey> {
  const parsed = parseLegacyApiKey(rawToken);
  if (!parsed) {
    throw ApiError.unauthorized(
      "Invalid API key format. Use sk-tokfai_<48 hex>; legacy sk-tokfai-xxx.xxx keys are deprecated and must be regenerated.",
      "invalid_token"
    );
  }

  const data = await fetchActiveKeyByKeyId(parsed.keyId);
  const candidate = hashSecret(parsed.secret);

  const decision = authDecisionForPresentedHash(candidate, data);
  if (decision !== "accept") {
    rejectPresentedKey(decision, rawToken, "legacy");
  }

  touchLastUsedAt(data!.id);
  return toVerifiedApiKey(data!);
}

/**
 * Look up the api_keys row by HMAC hash of the full bearer token (with
 * key_id / legacy fallbacks), and mark `last_used_at` (fire-and-forget).
 */
export async function verifyApiKeyToken(
  rawToken: string
): Promise<VerifiedApiKey> {
  if (isValidApiKeyFormat(rawToken)) {
    return verifyModernApiKey(rawToken);
  }

  if (rawToken.startsWith(LEGACY_PREFIX)) {
    return verifyLegacyApiKey(rawToken);
  }

  throw ApiError.unauthorized(
    "Invalid API key format. Use sk-tokfai_<48 hex>; legacy sk-tokfai-xxx.xxx keys are deprecated and must be regenerated.",
    "invalid_token"
  );
}
