import { timingSafeEqual } from "node:crypto";

import {
  classifyPresentedKey,
  storedPrefixMatchesFullKey,
  type PresentedKeyRejection,
} from "./apiKey.js";
import { hashSecretWithPepper, safeEqualHex } from "./hash.js";
import {
  decryptSecretWithMaterial,
  encryptSecretWithMaterial,
  type SecretDecryptFailure,
} from "./keyEncryption.js";

/**
 * Historical API key recovery.
 *
 * A stored prefix is not proof of the original credential. A write is allowed
 * only after the full key matches the current HMAC or a ciphertext that
 * decrypts with a known encryption secret. Identity columns, balances, and
 * usage history are never part of the patch.
 */

export const API_KEY_VERIFIER_PATCH_KEYS = [
  "hash",
  "encrypted_secret",
  "can_reveal",
] as const;

export const API_KEY_IDENTITY_FIELDS = [
  "id",
  "user_id",
  "tenant_id",
  "key_id",
  "prefix",
] as const;

export interface RecoveryError {
  ok: false;
  status: number;
  code: string;
  publicMessage: string;
  /** Log enum only. Never a key, secret, pepper, or ciphertext. */
  formatReason?: PresentedKeyRejection;
}

export interface ApiKeyRecoveryRow {
  id: string;
  user_id: string;
  tenant_id: string | null;
  key_id: string;
  prefix: string;
  hash: string;
  encrypted_secret: string | null;
  can_reveal: boolean | null;
  revoked_at: string | null;
}

export interface VerifierPatch {
  hash?: string;
  encrypted_secret?: string | null;
  can_reveal?: boolean | null;
}

export interface VerifierRollback {
  hash: string;
  encrypted_secret: string | null;
  can_reveal: boolean | null;
}

const MSG = {
  legacyDecrypt:
    "This API key was encrypted with a previous secret and cannot be copied. Your account, credits, and usage were not changed.",
  secretUnavailable:
    "This API key has no stored copy and cannot be revealed. Create a new key. Your account, credits, and usage were not changed.",
  revoked: "This API key has been revoked and cannot be copied.",
  forbidden: "You do not have permission to access this API key.",
  unverified:
    "The full API key could not be verified. A prefix match is not accepted, and this record was not changed.",
  conflict:
    "Stored key material does not match this API key. Nothing was changed.",
  identity:
    "This full API key does not belong to the selected record. Nothing was changed.",
  prefix:
    "This full API key does not match the stored prefix. Nothing was changed.",
  fullKey:
    "Submit the complete API key. A prefix or key id alone is not accepted.",
  formatRejected:
    "The submitted API key format was rejected. Spaces, quotes, letter case, and display prefixes are left unchanged, and this record was not changed.",
  encryptionUnavailable:
    "API key copy is temporarily unavailable. Nothing was changed.",
  notFound: "API key not found.",
} as const;

export function recoveryError(
  code:
    | "legacy_key_decrypt_failed"
    | "secret_unavailable"
    | "key_revoked"
    | "api_key_forbidden"
    | "legacy_key_unverified"
    | "key_material_conflict"
    | "key_identity_mismatch"
    | "key_prefix_mismatch"
    | "full_key_required"
    | "key_format_rejected"
    | "key_encryption_config_error"
    | "api_key_not_found"
): RecoveryError {
  switch (code) {
    case "legacy_key_decrypt_failed":
      return { ok: false, status: 409, code, publicMessage: MSG.legacyDecrypt };
    case "secret_unavailable":
      return { ok: false, status: 404, code, publicMessage: MSG.secretUnavailable };
    case "key_revoked":
      return { ok: false, status: 403, code, publicMessage: MSG.revoked };
    case "api_key_forbidden":
      return { ok: false, status: 403, code, publicMessage: MSG.forbidden };
    case "legacy_key_unverified":
      return { ok: false, status: 409, code, publicMessage: MSG.unverified };
    case "key_material_conflict":
      return { ok: false, status: 409, code, publicMessage: MSG.conflict };
    case "key_identity_mismatch":
      return { ok: false, status: 409, code, publicMessage: MSG.identity };
    case "key_prefix_mismatch":
      return { ok: false, status: 409, code, publicMessage: MSG.prefix };
    case "full_key_required":
      return { ok: false, status: 400, code, publicMessage: MSG.fullKey };
    case "key_format_rejected":
      return { ok: false, status: 400, code, publicMessage: MSG.formatRejected };
    case "key_encryption_config_error":
      return { ok: false, status: 503, code, publicMessage: MSG.encryptionUnavailable };
    case "api_key_not_found":
      return { ok: false, status: 404, code, publicMessage: MSG.notFound };
  }
}

export function ownershipDecision(
  actorUserId: string,
  row: { user_id: string } | null
): "missing" | "forbidden" | "owner" {
  if (!row) return "missing";
  if (row.user_id !== actorUserId) return "forbidden";
  return "owner";
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export type RevealClassification =
  | { ok: true; secret: string }
  | (RecoveryError & { logReason: SecretDecryptFailure | "revoked" | "absent" });

/**
 * Classify a copy/reveal without collapsing decrypt failure into HTTP 500.
 * The returned secret is for the response only; callers must not log it.
 */
export function classifyReveal(args: {
  revokedAt: string | null;
  encryptedSecret: string | null;
  encryptionSecret: string | undefined;
}): RevealClassification {
  if (args.revokedAt) {
    return { ...recoveryError("key_revoked"), logReason: "revoked" };
  }
  if (!args.encryptedSecret) {
    return { ...recoveryError("secret_unavailable"), logReason: "absent" };
  }
  const decrypted = decryptSecretWithMaterial(
    args.encryptedSecret,
    args.encryptionSecret ?? ""
  );
  if (!decrypted.ok) {
    if (decrypted.reason === "encryption_not_configured") {
      return {
        ...recoveryError("key_encryption_config_error"),
        logReason: decrypted.reason,
      };
    }
    return {
      ...recoveryError("legacy_key_decrypt_failed"),
      logReason: decrypted.reason,
    };
  }
  return { ok: true, secret: decrypted.plaintext };
}

export interface RebindPlan {
  ok: true;
  proof: "current_hash" | "current_ciphertext";
  changed: boolean;
  patch: VerifierPatch;
  rollback: VerifierRollback;
}

export type RebindResult = RebindPlan | RecoveryError;

function rollbackOf(row: ApiKeyRecoveryRow): VerifierRollback {
  return {
    hash: row.hash,
    encrypted_secret: row.encrypted_secret,
    can_reveal: row.can_reveal,
  };
}

function presentedKeyError(raw: string): RecoveryError | null {
  if (raw.length > 200) {
    return { ...recoveryError("key_format_rejected"), formatReason: "not_a_key" };
  }
  const classified = classifyPresentedKey(raw);
  if (classified.ok) return null;
  return {
    ...recoveryError("key_format_rejected"),
    formatReason: classified.reason,
  };
}

/**
 * Owner rebind. Prefix and key_id consistency are necessary and not sufficient.
 * Without a hash match or a ciphertext match, this returns 409 and no patch.
 */
export function planOwnerRebind(args: {
  row: ApiKeyRecoveryRow;
  presentedKey: string;
  currentPepper: string;
  currentEncryptionSecret: string | undefined;
}): RebindResult {
  if (args.row.revoked_at) return recoveryError("key_revoked");
  const formatError = presentedKeyError(args.presentedKey);
  if (formatError) return formatError;
  if (args.currentPepper.length < 32) {
    return recoveryError("key_encryption_config_error");
  }

  const classified = classifyPresentedKey(args.presentedKey);
  if (!classified.ok) {
    return {
      ...recoveryError("key_format_rejected"),
      formatReason: classified.reason,
    };
  }
  const presented = classified.presented;
  if (presented.keyId !== args.row.key_id) {
    return recoveryError("key_identity_mismatch");
  }
  if (!storedPrefixMatchesFullKey(presented.fullKey, args.row.prefix)) {
    return recoveryError("key_prefix_mismatch");
  }

  const presentedHash = hashSecretWithPepper(
    presented.hashMaterial,
    args.currentPepper
  );
  const hashOk = safeEqualHex(presentedHash, args.row.hash);
  const cipher = readCiphertext(
    args.row.encrypted_secret,
    args.currentEncryptionSecret,
    presented.fullKey
  );

  if (cipher.kind === "mismatch") return recoveryError("key_material_conflict");
  if (cipher.kind === "not_configured" && args.row.encrypted_secret) {
    return recoveryError("key_encryption_config_error");
  }

  if (hashOk && cipher.kind === "match") {
    return {
      ok: true,
      proof: "current_hash",
      changed: false,
      patch: {},
      rollback: rollbackOf(args.row),
    };
  }

  if (hashOk && (cipher.kind === "absent" || cipher.kind === "undecryptable")) {
    const encrypted = encryptSecretWithMaterial(
      presented.fullKey,
      args.currentEncryptionSecret ?? ""
    );
    if (!encrypted) return recoveryError("key_encryption_config_error");
    const check = decryptSecretWithMaterial(
      encrypted,
      args.currentEncryptionSecret ?? ""
    );
    if (!check.ok || !sameSecret(check.plaintext, presented.fullKey)) {
      return recoveryError("key_encryption_config_error");
    }
    return {
      ok: true,
      proof: "current_hash",
      changed: true,
      patch: { encrypted_secret: encrypted, can_reveal: true },
      rollback: rollbackOf(args.row),
    };
  }

  if (!hashOk && cipher.kind === "match") {
    return {
      ok: true,
      proof: "current_ciphertext",
      changed: true,
      patch: { hash: presentedHash, can_reveal: true },
      rollback: rollbackOf(args.row),
    };
  }

  return recoveryError("legacy_key_unverified");
}

type CipherRead =
  | { kind: "absent" }
  | { kind: "not_configured" }
  | { kind: "undecryptable" }
  | { kind: "match" }
  | { kind: "mismatch" };

function readCiphertext(
  encrypted: string | null,
  encryptionSecret: string | undefined,
  expectedPlaintext: string
): CipherRead {
  if (!encrypted) return { kind: "absent" };
  const decrypted = decryptSecretWithMaterial(encrypted, encryptionSecret ?? "");
  if (!decrypted.ok) {
    return decrypted.reason === "encryption_not_configured"
      ? { kind: "not_configured" }
      : { kind: "undecryptable" };
  }
  return sameSecret(decrypted.plaintext, expectedPlaintext)
    ? { kind: "match" }
    : { kind: "mismatch" };
}

export interface MigrationPlan {
  ok: true;
  proof: "legacy_ciphertext" | "current_ciphertext";
  changed: boolean;
  patch: VerifierPatch;
  rollback: VerifierRollback;
  identity: Pick<
    ApiKeyRecoveryRow,
    "id" | "user_id" | "tenant_id" | "key_id" | "prefix"
  >;
}

/**
 * Migrate one row after the historical encryption secret decrypts it.
 * Decrypt failure produces no patch. The plaintext never leaves this function.
 */
export function planLegacyCiphertextMigration(args: {
  row: ApiKeyRecoveryRow;
  legacyEncryptionSecret: string;
  currentPepper: string;
  currentEncryptionSecret: string;
}): MigrationPlan | RecoveryError {
  if (args.row.revoked_at) return recoveryError("key_revoked");
  if (!args.row.encrypted_secret) return recoveryError("secret_unavailable");
  if (
    args.currentPepper.length < 32 ||
    args.currentEncryptionSecret.length < 32
  ) {
    return recoveryError("key_encryption_config_error");
  }

  const legacy = decryptSecretWithMaterial(
    args.row.encrypted_secret,
    args.legacyEncryptionSecret
  );
  const current = decryptSecretWithMaterial(
    args.row.encrypted_secret,
    args.currentEncryptionSecret
  );

  if (!legacy.ok && !current.ok) {
    return recoveryError("legacy_key_decrypt_failed");
  }
  if (
    legacy.ok &&
    current.ok &&
    !sameSecret(legacy.plaintext, current.plaintext)
  ) {
    return recoveryError("key_material_conflict");
  }

  const plaintext = legacy.ok
    ? legacy.plaintext
    : current.ok
      ? current.plaintext
      : "";
  if (!plaintext) return recoveryError("legacy_key_decrypt_failed");
  const classifiedPlaintext = classifyPresentedKey(plaintext);
  if (!classifiedPlaintext.ok) {
    return {
      ...recoveryError("key_format_rejected"),
      formatReason: classifiedPlaintext.reason,
    };
  }
  const presented = classifiedPlaintext.presented;
  if (presented.keyId !== args.row.key_id) {
    return recoveryError("key_identity_mismatch");
  }
  if (!storedPrefixMatchesFullKey(plaintext, args.row.prefix)) {
    return recoveryError("key_prefix_mismatch");
  }

  const nextHash = hashSecretWithPepper(presented.hashMaterial, args.currentPepper);
  const hashOk = safeEqualHex(nextHash, args.row.hash);
  const currentReadable =
    current.ok && sameSecret(current.plaintext, plaintext);

  if (hashOk && currentReadable) {
    return {
      ok: true,
      proof: "current_ciphertext",
      changed: false,
      patch: {},
      rollback: rollbackOf(args.row),
      identity: identityOf(args.row),
    };
  }

  const nextCipher = encryptSecretWithMaterial(
    plaintext,
    args.currentEncryptionSecret
  );
  if (!nextCipher) return recoveryError("key_encryption_config_error");
  const roundtrip = decryptSecretWithMaterial(
    nextCipher,
    args.currentEncryptionSecret
  );
  if (!roundtrip.ok || !sameSecret(roundtrip.plaintext, plaintext)) {
    return recoveryError("key_encryption_config_error");
  }

  return {
    ok: true,
    proof: "legacy_ciphertext",
    changed: true,
    patch: {
      hash: nextHash,
      encrypted_secret: nextCipher,
      can_reveal: true,
    },
    rollback: rollbackOf(args.row),
    identity: identityOf(args.row),
  };
}

function identityOf(row: ApiKeyRecoveryRow) {
  return {
    id: row.id,
    user_id: row.user_id,
    tenant_id: row.tenant_id,
    key_id: row.key_id,
    prefix: row.prefix,
  };
}

export function assertSingleRecoveryId(
  id: string
): { ok: true; id: string } | RecoveryError {
  const trimmed = id.trim();
  if (
    !trimmed ||
    trimmed.includes(",") ||
    trimmed === "*" ||
    trimmed.toLowerCase() === "all" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      trimmed
    )
  ) {
    return {
      ok: false,
      status: 400,
      code: "invalid_recovery_id",
      publicMessage: "Recovery accepts one API key id.",
    };
  }
  return { ok: true, id: trimmed };
}

export function patchTouchesOnlyVerifiers(patch: VerifierPatch): boolean {
  const allowed = new Set<string>(API_KEY_VERIFIER_PATCH_KEYS);
  return Object.keys(patch).every((key) => allowed.has(key));
}

export function billingReachedForAuthDecision(
  decision: "accept" | "invalid_token" | "key_revoked"
): boolean {
  return decision === "accept";
}
