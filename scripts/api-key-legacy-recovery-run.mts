import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  authDecisionForPresentedHash,
  classifyPresentedKey,
  generateApiKey,
  identifyPresentedApiKey,
  isValidApiKeyFormat,
} from "../apps/dmit-api/src/auth/apiKey.js";
import {
  API_KEY_IDENTITY_FIELDS,
  API_KEY_VERIFIER_PATCH_KEYS,
  assertSingleRecoveryId,
  billingReachedForAuthDecision,
  classifyReveal,
  ownershipDecision,
  patchTouchesOnlyVerifiers,
  planLegacyCiphertextMigration,
  planOwnerRebind,
  type ApiKeyRecoveryRow,
} from "../apps/dmit-api/src/auth/apiKeyRecovery.js";
import { hashSecretWithPepper } from "../apps/dmit-api/src/auth/hash.js";
import {
  decryptSecret,
  decryptSecretWithMaterial,
  encryptSecretWithMaterial,
} from "../apps/dmit-api/src/auth/keyEncryption.js";
import { ApiError } from "../apps/dmit-api/src/errors.js";
import { env } from "../apps/dmit-api/src/env.js";

const PASS = "TOKFAI_API_KEY_LEGACY_RECOVERY_UNIT_PASS";
const FAIL = "TOKFAI_API_KEY_LEGACY_RECOVERY_FAIL";
const CURRENT_PEPPER = env.TOKEN_PEPPER;
const CURRENT_ENC = env.TOKFAI_KEY_ENCRYPTION_SECRET ?? "";
const LEGACY_PEPPER = "legacy_pepper_value_at_least_32_chars";
const LEGACY_ENC = "legacy_encryption_secret_32_chars_min";

function fail(name: string): never {
  console.error(`CASE ${name}=fail`);
  console.log(FAIL);
  process.exit(1);
}

function check(name: string, ok: boolean) {
  if (!ok) fail(name);
  console.log(`CASE ${name}=ok`);
}

function modernKey(): string {
  return `sk-tokfai_${randomBytes(24).toString("hex")}`;
}

function rowFor(
  fullKey: string,
  pepper: string,
  ciphertext: string | null,
  extra: Partial<ApiKeyRecoveryRow> = {}
): ApiKeyRecoveryRow {
  const presented = identifyPresentedApiKey(fullKey);
  if (!presented) fail("fixture");
  return {
    id: extra.id ?? randomUUID(),
    user_id: extra.user_id ?? randomUUID(),
    tenant_id: extra.tenant_id === undefined ? randomUUID() : extra.tenant_id,
    key_id: presented.keyId,
    prefix: extra.prefix ?? `${fullKey.slice(0, 22)}...`,
    hash: hashSecretWithPepper(presented.hashMaterial, pepper),
    encrypted_secret: ciphertext,
    can_reveal: ciphertext ? true : false,
    revoked_at: extra.revoked_at ?? null,
  };
}

function runUnitTests() {
  const fresh = generateApiKey();
  const freshCipher = encryptSecretWithMaterial(fresh.fullKey, CURRENT_ENC);
  check("new_key_ciphertext", Boolean(freshCipher));
  const freshRow = rowFor(fresh.fullKey, CURRENT_PEPPER, freshCipher, {
    prefix: fresh.prefix,
    key_id: fresh.keyId,
  });
  const freshAuth = authDecisionForPresentedHash(
    hashSecretWithPepper(fresh.fullKey, CURRENT_PEPPER),
    freshRow
  );
  check("new_key_auth", freshAuth === "accept");
  check("new_key_billing_gate", billingReachedForAuthDecision(freshAuth));
  const freshReveal = classifyReveal({
    revokedAt: null,
    encryptedSecret: freshCipher,
    encryptionSecret: CURRENT_ENC,
  });
  check(
    "new_key_reveal",
    freshReveal.ok === true && freshReveal.secret === fresh.fullKey
  );

  const oldKey = modernKey();
  const oldCipher = encryptSecretWithMaterial(oldKey, LEGACY_ENC);
  const oldRow = rowFor(oldKey, LEGACY_PEPPER, oldCipher);
  const oldAuth = authDecisionForPresentedHash(
    hashSecretWithPepper(oldKey, CURRENT_PEPPER),
    oldRow
  );
  check("old_key_auth", oldAuth === "invalid_token");
  check("old_key_billing_gate_closed", !billingReachedForAuthDecision(oldAuth));
  const oldReveal = classifyReveal({
    revokedAt: null,
    encryptedSecret: oldCipher,
    encryptionSecret: CURRENT_ENC,
  });
  check(
    "old_key_reveal",
    oldReveal.ok === false &&
      oldReveal.code === "legacy_key_decrypt_failed" &&
      oldReveal.status === 409 &&
      oldReveal.publicMessage !== "Internal error." &&
      !oldReveal.publicMessage.toLowerCase().includes("internal error")
  );

  const absent = classifyReveal({
    revokedAt: null,
    encryptedSecret: null,
    encryptionSecret: CURRENT_ENC,
  });
  check(
    "no_ciphertext",
    absent.ok === false &&
      absent.code === "secret_unavailable" &&
      absent.status === 404
  );

  const revoked = classifyReveal({
    revokedAt: new Date().toISOString(),
    encryptedSecret: freshCipher,
    encryptionSecret: CURRENT_ENC,
  });
  check(
    "revoked",
    revoked.ok === false && revoked.code === "key_revoked" && revoked.status === 403
  );

  check(
    "forbidden",
    ownershipDecision("user-a", { user_id: "user-b" }) === "forbidden"
  );
  check("missing", ownershipDecision("user-a", null) === "missing");
  check(
    "owner",
    ownershipDecision(freshRow.user_id, freshRow) === "owner"
  );

  const prefixOnly = planOwnerRebind({
    row: oldRow,
    presentedKey: oldRow.prefix,
    currentPepper: CURRENT_PEPPER,
    currentEncryptionSecret: CURRENT_ENC,
  });
  check(
    "prefix_only_rejected",
    prefixOnly.ok === false &&
      prefixOnly.code === "key_format_rejected" &&
      prefixOnly.formatReason === "ellipsis" &&
      !("patch" in prefixOnly)
  );

  const unverified = planOwnerRebind({
    row: oldRow,
    presentedKey: oldKey,
    currentPepper: CURRENT_PEPPER,
    currentEncryptionSecret: CURRENT_ENC,
  });
  check(
    "unverified_rebind_no_write",
    unverified.ok === false && unverified.code === "legacy_key_unverified"
  );

  const swappedTail = `${oldKey.slice(0, 22)}${randomBytes(18).toString("hex")}`;
  const conflict = planOwnerRebind({
    row: rowFor(oldKey, CURRENT_PEPPER, encryptSecretWithMaterial(oldKey, CURRENT_ENC)),
    presentedKey: swappedTail,
    currentPepper: CURRENT_PEPPER,
    currentEncryptionSecret: CURRENT_ENC,
  });
  check(
    "same_prefix_different_secret_rejected",
    conflict.ok === false && conflict.code === "key_material_conflict"
  );

  const hashRepair = planOwnerRebind({
    row: oldRow,
    presentedKey: oldKey,
    currentPepper: LEGACY_PEPPER,
    currentEncryptionSecret: CURRENT_ENC,
  });
  check(
    "hash_match_rewrites_ciphertext_only",
    hashRepair.ok === true &&
      hashRepair.changed &&
      hashRepair.proof === "current_hash" &&
      hashRepair.patch.hash === undefined &&
      typeof hashRepair.patch.encrypted_secret === "string" &&
      patchTouchesOnlyVerifiers(hashRepair.patch) &&
      API_KEY_IDENTITY_FIELDS.every((field) => !(field in hashRepair.patch))
  );
  if (hashRepair.ok === true && typeof hashRepair.patch.encrypted_secret === "string") {
    const repaired = decryptSecretWithMaterial(
      hashRepair.patch.encrypted_secret,
      CURRENT_ENC
    );
    check("hash_match_roundtrip", repaired.ok && repaired.plaintext === oldKey);
  } else {
    fail("hash_match_roundtrip");
  }

  const cipherRow = rowFor(
    oldKey,
    LEGACY_PEPPER,
    encryptSecretWithMaterial(oldKey, CURRENT_ENC)
  );
  const hashRewrite = planOwnerRebind({
    row: cipherRow,
    presentedKey: oldKey,
    currentPepper: CURRENT_PEPPER,
    currentEncryptionSecret: CURRENT_ENC,
  });
  check(
    "ciphertext_match_rewrites_hash_only",
    hashRewrite.ok === true &&
      hashRewrite.changed &&
      hashRewrite.proof === "current_ciphertext" &&
      hashRewrite.patch.encrypted_secret === undefined &&
      hashRewrite.patch.hash === hashSecretWithPepper(oldKey, CURRENT_PEPPER) &&
      patchTouchesOnlyVerifiers(hashRewrite.patch)
  );

  const wrongLegacy = planLegacyCiphertextMigration({
    row: oldRow,
    legacyEncryptionSecret: "not_the_historical_secret_32_chars_xx",
    currentPepper: CURRENT_PEPPER,
    currentEncryptionSecret: CURRENT_ENC,
  });
  check(
    "migration_wrong_secret",
    wrongLegacy.ok === false && wrongLegacy.code === "legacy_key_decrypt_failed"
  );

  const shortPrefixRow = rowFor(oldKey, LEGACY_PEPPER, oldCipher, {
    prefix: `${oldKey.slice(0, 18)}...`,
  });
  const migrated = planLegacyCiphertextMigration({
    row: shortPrefixRow,
    legacyEncryptionSecret: LEGACY_ENC,
    currentPepper: CURRENT_PEPPER,
    currentEncryptionSecret: CURRENT_ENC,
  });
  check(
    "migration_ready",
    migrated.ok === true &&
      migrated.changed &&
      migrated.proof === "legacy_ciphertext" &&
      patchTouchesOnlyVerifiers(migrated.patch) &&
      migrated.identity.id === shortPrefixRow.id &&
      migrated.identity.user_id === shortPrefixRow.user_id &&
      migrated.identity.tenant_id === shortPrefixRow.tenant_id &&
      migrated.identity.key_id === shortPrefixRow.key_id &&
      migrated.identity.prefix === shortPrefixRow.prefix &&
      migrated.rollback.hash === shortPrefixRow.hash &&
      migrated.rollback.encrypted_secret === shortPrefixRow.encrypted_secret
  );
  if (migrated.ok === false || typeof migrated.patch.encrypted_secret !== "string") {
    fail("migration_roundtrip");
  }
  const migratedPlain = decryptSecretWithMaterial(
    migrated.patch.encrypted_secret,
    CURRENT_ENC
  );
  const migratedAuth = authDecisionForPresentedHash(
    hashSecretWithPepper(oldKey, CURRENT_PEPPER),
    {
      hash: migrated.patch.hash ?? "",
      revoked_at: null,
    }
  );
  check(
    "migration_restores_auth_and_copy",
    migratedPlain.ok &&
      migratedPlain.plaintext === oldKey &&
      migratedAuth === "accept" &&
      billingReachedForAuthDecision(migratedAuth)
  );
  const creditKeys = [
    "credits_balance",
    "credit_ledger",
    "user_id",
    "tenant_id",
    "usage_logs",
  ];
  check(
    "migration_does_not_touch_account",
    creditKeys.every((key) => !(key in migrated.patch))
  );

  const already = planLegacyCiphertextMigration({
    row: freshRow,
    legacyEncryptionSecret: CURRENT_ENC,
    currentPepper: CURRENT_PEPPER,
    currentEncryptionSecret: CURRENT_ENC,
  });
  check("already_current_no_write", already.ok === true && already.changed === false);

  const spaced = ` ${fresh.fullKey} `;
  const spacedPlan = planOwnerRebind({
    row: freshRow,
    presentedKey: spaced,
    currentPepper: CURRENT_PEPPER,
    currentEncryptionSecret: CURRENT_ENC,
  });
  check(
    "surrounding_whitespace_does_not_authenticate",
    spacedPlan.ok === false &&
      spacedPlan.code === "key_format_rejected" &&
      spacedPlan.formatReason === "surrounding_whitespace" &&
      !("patch" in spacedPlan) &&
      isValidApiKeyFormat(spaced) === false
  );

  let upperHex = fresh.fullKey.slice(10).toUpperCase();
  if (!/[A-F]/.test(upperHex)) upperHex = `A${upperHex.slice(1)}`;
  const upper = `${fresh.fullKey.slice(0, 10)}${upperHex}`;
  const upperPlan = planOwnerRebind({
    row: freshRow,
    presentedKey: upper,
    currentPepper: CURRENT_PEPPER,
    currentEncryptionSecret: CURRENT_ENC,
  });
  check(
    "uppercase_hex_is_format_not_auth",
    upperPlan.ok === false &&
      upperPlan.code === "key_format_rejected" &&
      upperPlan.formatReason === "uppercase_hex" &&
      !("patch" in upperPlan)
  );

  const quotedPlan = planOwnerRebind({
    row: freshRow,
    presentedKey: `"${fresh.fullKey}"`,
    currentPepper: CURRENT_PEPPER,
    currentEncryptionSecret: CURRENT_ENC,
  });
  check(
    "quotes_are_not_stripped",
    quotedPlan.ok === false &&
      quotedPlan.code === "key_format_rejected" &&
      quotedPlan.formatReason === "quoted"
  );

  const internalPlan = planOwnerRebind({
    row: freshRow,
    presentedKey: `${fresh.fullKey.slice(0, 20)} ${fresh.fullKey.slice(20)}`,
    currentPepper: CURRENT_PEPPER,
    currentEncryptionSecret: CURRENT_ENC,
  });
  check(
    "internal_whitespace_is_format_not_auth",
    internalPlan.ok === false &&
      internalPlan.formatReason === "internal_whitespace"
  );

  const legacyFull = "sk-tokfai-Ab12cd34.secretHalfValue";
  const legacyPresented = classifyPresentedKey(legacyFull);
  const legacyRow = rowFor(legacyFull, LEGACY_PEPPER, null, {
    prefix: "sk-tokfai-Ab12cd34",
  });
  const legacyAuthMismatch = planOwnerRebind({
    row: legacyRow,
    presentedKey: legacyFull,
    currentPepper: CURRENT_PEPPER,
    currentEncryptionSecret: CURRENT_ENC,
  });
  const legacySpaced = planOwnerRebind({
    row: legacyRow,
    presentedKey: `${legacyFull} `,
    currentPepper: LEGACY_PEPPER,
    currentEncryptionSecret: CURRENT_ENC,
  });
  check(
    "legacy_prefix_is_format_auth_is_separate",
    legacyPresented.ok === true &&
      legacyPresented.presented.format === "legacy" &&
      legacyAuthMismatch.ok === false &&
      legacyAuthMismatch.code === "legacy_key_unverified" &&
      legacySpaced.ok === false &&
      legacySpaced.code === "key_format_rejected"
  );

  let writes = 0;
  const commitIfAllowed = (plan: { ok: boolean; changed?: boolean }) => {
    if (plan.ok === true && plan.changed === true) writes += 1;
  };
  commitIfAllowed(spacedPlan);
  commitIfAllowed(unverified);
  commitIfAllowed(wrongLegacy);
  commitIfAllowed(legacyAuthMismatch);
  check("rejected_plans_do_not_write", writes === 0);

  if (migrated.ok === true) {
    const applied: ApiKeyRecoveryRow = {
      ...shortPrefixRow,
      hash: migrated.patch.hash ?? shortPrefixRow.hash,
      encrypted_secret:
        typeof migrated.patch.encrypted_secret === "string"
          ? migrated.patch.encrypted_secret
          : shortPrefixRow.encrypted_secret,
      can_reveal: true,
    };
    const second = planLegacyCiphertextMigration({
      row: applied,
      legacyEncryptionSecret: LEGACY_ENC,
      currentPepper: CURRENT_PEPPER,
      currentEncryptionSecret: CURRENT_ENC,
    });
    const third = planLegacyCiphertextMigration({
      row: applied,
      legacyEncryptionSecret: LEGACY_ENC,
      currentPepper: CURRENT_PEPPER,
      currentEncryptionSecret: CURRENT_ENC,
    });
    check(
      "repeat_migration_is_idempotent",
      second.ok === true &&
        second.changed === false &&
        third.ok === true &&
        third.changed === false &&
        Object.keys(second.patch).length === 0
    );
  } else {
    fail("repeat_migration_is_idempotent");
  }

  const leaked = JSON.stringify({
    spacedPlan,
    upperPlan,
    unverified,
    wrongLegacy,
  });
  check(
    "errors_do_not_contain_key_or_pepper",
    !leaked.includes(fresh.fullKey) &&
      !leaked.includes(oldKey) &&
      !leaked.includes(CURRENT_PEPPER) &&
      !leaked.includes(LEGACY_PEPPER) &&
      !leaked.includes(CURRENT_ENC) &&
      !leaked.includes(LEGACY_ENC)
  );

  check("reject_all_ids", assertSingleRecoveryId("all").ok === false);
  check(
    "reject_many_ids",
    assertSingleRecoveryId(`${freshRow.id},${oldRow.id}`).ok === false
  );
  check("accept_one_id", assertSingleRecoveryId(freshRow.id).ok === true);

  let channelStillGeneric = false;
  try {
    decryptSecret("v1:aa:bb:cc");
  } catch (err) {
    channelStillGeneric =
      err instanceof ApiError &&
      err.status === 500 &&
      err.publicMessage === "Internal error." &&
      err.code === "key_decrypt_failed";
  }
  check("channel_decrypt_stays_generic", channelStillGeneric);

  const recoverySrc = readFileSync(
    new URL("../apps/dmit-api/src/auth/apiKeyRecovery.ts", import.meta.url),
    "utf8"
  );
  const actionSrc = readFileSync(
    new URL("../apps/dmit-api/src/routes/apiKeyActions.ts", import.meta.url),
    "utf8"
  );
  check(
    "recovery_code_does_not_bill",
    !recoverySrc.includes("record_usage_and_debit") &&
      !recoverySrc.includes("credits_balance") &&
      !actionSrc.includes("record_usage_and_debit") &&
      !actionSrc.includes("credits_balance")
  );
  check(
    "verifier_key_list",
    API_KEY_VERIFIER_PATCH_KEYS.join() === "hash,encrypted_secret,can_reveal"
  );
  const authSrc = readFileSync(
    new URL("../apps/dmit-api/src/auth/apiKey.ts", import.meta.url),
    "utf8"
  );
  const verifyBody = authSrc.slice(
    authSrc.indexOf("export async function verifyApiKeyToken")
  );
  const rebindFn = recoverySrc.slice(
    recoverySrc.indexOf("export function planOwnerRebind"),
    recoverySrc.indexOf("type CipherRead")
  );
  const actionSrcTrim = actionSrc.slice(
    actionSrc.indexOf("export async function rebindApiKey")
  );
  check(
    "auth_and_rebind_do_not_trim_key_bytes",
    verifyBody.length > 0 &&
      rebindFn.length > 0 &&
      actionSrcTrim.length > 0 &&
      !verifyBody.includes(".trim(") &&
      !rebindFn.includes(".trim(") &&
      !actionSrcTrim.includes("secret.trim(") &&
      !actionSrcTrim.includes("presentedKey.trim(")
  );

  console.log("database_write=false");
  console.log(PASS);
}

function argValue(flag: string): string | null {
  const index = process.argv.indexOf(flag);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) return null;
  return value;
}

function printPlan(fields: Record<string, string | boolean>) {
  for (const [key, value] of Object.entries(fields)) {
    console.log(`${key}=${value}`);
  }
}

async function runOperator() {
  const { findApiKeyForRecovery, commitApiKeyVerifierPatch } = await import(
    "../apps/dmit-api/src/lib/apiKeysDb.ts"
  );
  const commit =
    process.argv.includes("--commit") &&
    process.env.TOKFAI_LEGACY_KEY_RECOVERY_CONFIRM === "YES";
  if (process.argv.includes("--commit") && !commit) {
    console.error("refusing commit without TOKFAI_LEGACY_KEY_RECOVERY_CONFIRM=YES");
    console.log(FAIL);
    process.exit(2);
  }

  const rollbackPath = argValue("--rollback");
  if (rollbackPath) {
    const backup = JSON.parse(readFileSync(rollbackPath, "utf8")) as {
      version?: number;
      id?: string;
      user_id?: string;
      tenant_id?: string | null;
      key_id?: string;
      prefix?: string;
      previous?: {
        hash?: string;
        encrypted_secret?: string | null;
        can_reveal?: boolean | null;
      };
      migrated_hash?: string;
    };
    const idCheck = assertSingleRecoveryId(backup.id ?? "");
    if (
      backup.version !== 1 ||
      idCheck.ok === false ||
      !backup.user_id ||
      !backup.previous?.hash ||
      !backup.migrated_hash
    ) {
      console.error("rollback file is not a version 1 single-row backup");
      console.log(FAIL);
      process.exit(2);
    }
    const loaded = await findApiKeyForRecovery(idCheck.id);
    if (loaded.error || !loaded.data) {
      console.error("rollback row was not found");
      console.log(FAIL);
      process.exit(1);
    }
    const row = loaded.data;
    const identityOk =
      row.user_id === backup.user_id &&
      (row.tenant_id ?? null) === (backup.tenant_id ?? null) &&
      row.key_id === backup.key_id &&
      row.prefix === backup.prefix &&
      row.hash === backup.migrated_hash;
    printPlan({
      mode: commit ? "rollback-commit" : "rollback-dry-run",
      id: row.id,
      identity_unchanged: identityOk,
      database_write: false,
      credits_touched: false,
    });
    if (!identityOk) {
      console.log(FAIL);
      process.exit(1);
    }
    if (!commit) {
      console.log("TOKFAI_API_KEY_LEGACY_RECOVERY_DRY_RUN");
      return;
    }
    const written = await commitApiKeyVerifierPatch({
      id: row.id,
      userId: row.user_id,
      expectedHash: row.hash,
      patch: {
        hash: backup.previous.hash,
        encrypted_secret: backup.previous.encrypted_secret ?? null,
        can_reveal: backup.previous.can_reveal ?? null,
      },
    });
    printPlan({ database_write: written.ok === true, write_code: written.ok ? "ok" : written.code });
    if (!written.ok) {
      console.log(FAIL);
      process.exit(1);
    }
    console.log("TOKFAI_API_KEY_LEGACY_RECOVERY_ROLLBACK_OK");
    return;
  }

  const idArg = argValue("--id");
  const idCheck = assertSingleRecoveryId(idArg ?? "");
  if (idCheck.ok === false) {
    console.error("pass one --id <uuid>");
    console.log(FAIL);
    process.exit(2);
  }
  const loaded = await findApiKeyForRecovery(idCheck.id);
  if (loaded.error || !loaded.data) {
    console.error(loaded.error ? "row lookup failed" : "row not found");
    console.log(FAIL);
    process.exit(1);
  }
  const plan = planLegacyCiphertextMigration({
    row: loaded.data,
    legacyEncryptionSecret: process.env.TOKFAI_LEGACY_KEY_ENCRYPTION_SECRET ?? "",
    currentPepper: env.TOKEN_PEPPER,
    currentEncryptionSecret: env.TOKFAI_KEY_ENCRYPTION_SECRET ?? "",
  });
  if (plan.ok === false) {
    printPlan({
      mode: "dry-run",
      id: loaded.data.id,
      result: plan.code,
      database_write: false,
      credits_touched: false,
    });
    console.log(FAIL);
    process.exit(1);
  }
  printPlan({
    mode: commit ? "commit" : "dry-run",
    id: plan.identity.id,
    result: plan.changed ? "ready" : "already_current",
    proof: plan.proof,
    changed: plan.changed,
    identity_unchanged: true,
    verifier_fields_only: patchTouchesOnlyVerifiers(plan.patch),
    database_write: false,
    credits_touched: false,
    commit_pending: Boolean(commit && plan.changed),
  });
  if (!plan.changed || !commit) {
    console.log("TOKFAI_API_KEY_LEGACY_RECOVERY_DRY_RUN");
    return;
  }

  const backupDir = join(process.cwd(), "tmp", "api-key-recovery");
  mkdirSync(backupDir, { recursive: true });
  const backupFile = join(
    backupDir,
    `${plan.identity.id}.${Date.now()}.json`
  );
  const body = JSON.stringify(
    {
      version: 1,
      id: plan.identity.id,
      user_id: plan.identity.user_id,
      tenant_id: plan.identity.tenant_id,
      key_id: plan.identity.key_id,
      prefix: plan.identity.prefix,
      previous: plan.rollback,
      migrated_hash: plan.patch.hash,
    },
    null,
    2
  );
  writeFileSync(backupFile, body, { mode: 0o600 });
  chmodSync(backupFile, 0o600);
  const written = await commitApiKeyVerifierPatch({
    id: plan.identity.id,
    userId: plan.identity.user_id,
    expectedHash: plan.rollback.hash,
    patch: plan.patch,
  });
  printPlan({
    backup: backupFile,
    database_write: written.ok === true,
    write_code: written.ok ? "ok" : written.code,
  });
  if (!written.ok) {
    console.log(FAIL);
    process.exit(1);
  }
  console.log("TOKFAI_API_KEY_LEGACY_RECOVERY_COMMIT_OK");
}

const wantsOperator =
  process.argv.includes("--id") || process.argv.includes("--rollback");
if (wantsOperator) {
  await runOperator();
} else {
  runUnitTests();
}
