import type { PostgrestError } from "@supabase/supabase-js";

import type { ApiKeyRecoveryRow, VerifierPatch } from "../auth/apiKeyRecovery.js";
import { encryptSecretIfConfigured } from "../auth/keyEncryption.js";
import type { NewApiKeyMaterial } from "../auth/apiKey.js";
import { ApiError } from "../errors.js";
import { isSupabaseAdminConfigured, supabaseAdmin } from "../supabase.js";
import type { ApiKeyRow } from "../types.js";

/** Columns present in production before P766.2. */
export function apiKeysAdminConfigError(): ApiError {
  return new ApiError({
    status: 503,
    message: "SUPABASE_SERVICE_ROLE_KEY is not configured.",
    publicMessage: "API key management is temporarily unavailable.",
    code: "config_error",
    type: "server_error",
  });
}

function requireAdminClient() {
  if (!isSupabaseAdminConfigured()) {
    throw apiKeysAdminConfigError();
  }
  return supabaseAdmin();
}

export const API_KEY_BASE_SELECT =
  "id, name, prefix, key_id, created_at, last_used_at, revoked_at";

export const API_KEY_LIST_SELECT = `${API_KEY_BASE_SELECT}, can_reveal`;

export const API_KEY_LIST_FALLBACK_SELECT =
  `${API_KEY_BASE_SELECT}, encrypted_secret`;

type ApiKeyListRow = Pick<
  ApiKeyRow,
  | "id"
  | "name"
  | "prefix"
  | "key_id"
  | "created_at"
  | "last_used_at"
  | "revoked_at"
> & {
  can_reveal?: boolean | null;
  encrypted_secret?: string | null;
};

export interface ApiKeyListItem {
  id: string;
  name: string;
  prefix: string;
  key_id: string;
  status: "active" | "revoked";
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  can_reveal: boolean;
}

export function resolveCanReveal(row: ApiKeyListRow): boolean {
  if (row.revoked_at) return false;
  if (typeof row.can_reveal === "boolean") return row.can_reveal;
  return Boolean(row.encrypted_secret);
}

export function mapApiKeyListRow(row: ApiKeyListRow): ApiKeyListItem {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    key_id: row.key_id,
    status: row.revoked_at ? "revoked" : "active",
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
    can_reveal: resolveCanReveal(row),
  };
}

function isMissingCanRevealColumn(error: PostgrestError | null): boolean {
  if (!error) return false;
  const msg = error.message.toLowerCase();
  return msg.includes("can_reveal") && msg.includes("does not exist");
}

export async function listApiKeysForUser(
  userId: string
): Promise<{ data: ApiKeyListItem[]; error: PostgrestError | null }> {
  const sb = requireAdminClient();
  const primary = await sb
    .from("api_keys")
    .select<string, ApiKeyListRow>(API_KEY_LIST_SELECT)
    .eq("user_id", userId)
    .order("created_at", { ascending: false });

  if (!primary.error) {
    return {
      data: (primary.data ?? []).map(mapApiKeyListRow),
      error: null,
    };
  }

  if (!isMissingCanRevealColumn(primary.error)) {
    return { data: [], error: primary.error };
  }

  const fallback = await sb
    .from("api_keys")
    .select<string, ApiKeyListRow>(API_KEY_LIST_FALLBACK_SELECT)
    .eq("user_id", userId)
    .order("created_at", { ascending: false });

  if (fallback.error) {
    return { data: [], error: fallback.error };
  }

  return {
    data: (fallback.data ?? []).map(mapApiKeyListRow),
    error: null,
  };
}

export type { NewApiKeyMaterial };

export interface ApiKeyInsertPayload {
  user_id: string;
  name: string;
  key_id: string;
  prefix: string;
  hash: string;
  encrypted_secret: string | null;
  can_reveal: boolean;
  tenant_id?: string | null;
}

export function buildApiKeyInsertPayload(
  userId: string,
  name: string,
  material: NewApiKeyMaterial,
  tenantId?: string | null
): ApiKeyInsertPayload {
  const encryptedSecret = encryptSecretIfConfigured(material.fullKey);
  return {
    user_id: userId,
    name,
    key_id: material.keyId,
    prefix: material.prefix,
    hash: material.hash,
    encrypted_secret: encryptedSecret,
    can_reveal: Boolean(encryptedSecret),
    tenant_id: tenantId ?? null,
  };
}

export async function insertApiKeyRow(
  payload: ApiKeyInsertPayload
): Promise<{
  data: Pick<
    ApiKeyRow,
    "id" | "name" | "prefix" | "created_at" | "last_used_at" | "revoked_at"
  > | null;
  error: PostgrestError | null;
}> {
  const sb = requireAdminClient();
  const withCanReveal = await sb
    .from("api_keys")
    .insert(payload)
    .select(
      "id, name, prefix, created_at, last_used_at, revoked_at"
    )
    .single();

  if (!withCanReveal.error) {
    return withCanReveal;
  }

  const msg = withCanReveal.error.message.toLowerCase();
  if (msg.includes("tenant_id") && msg.includes("does not exist")) {
    const { tenant_id: _tenantId, ...withoutTenant } = payload;
    const retry = await sb
      .from("api_keys")
      .insert(withoutTenant)
      .select("id, name, prefix, created_at, last_used_at, revoked_at")
      .single();
    if (!retry.error || !isMissingCanRevealColumn(retry.error)) {
      return retry;
    }
    const { can_reveal: _canReveal, ...legacyPayload } = withoutTenant;
    return sb
      .from("api_keys")
      .insert(legacyPayload)
      .select("id, name, prefix, created_at, last_used_at, revoked_at")
      .single();
  }

  if (!isMissingCanRevealColumn(withCanReveal.error)) {
    return withCanReveal;
  }

  const { can_reveal: _canReveal, ...legacyPayload } = payload;
  return sb
    .from("api_keys")
    .insert(legacyPayload)
    .select("id, name, prefix, created_at, last_used_at, revoked_at")
    .single();
}

function isMissingCanRevealOnWrite(error: PostgrestError | null): boolean {
  return isMissingCanRevealColumn(error);
}

export async function revokeApiKeyRow(
  id: string,
  userId: string,
  revokedAt: string
): Promise<{
  data: Pick<ApiKeyRow, "id" | "revoked_at"> | null;
  error: PostgrestError | null;
}> {
  const sb = requireAdminClient();
  const withFlag = await sb
    .from("api_keys")
    .update({ revoked_at: revokedAt, can_reveal: false })
    .eq("id", id)
    .eq("user_id", userId)
    .select("id, revoked_at")
    .maybeSingle();

  if (!withFlag.error) {
    return withFlag;
  }

  if (!isMissingCanRevealOnWrite(withFlag.error)) {
    return withFlag;
  }

  return sb
    .from("api_keys")
    .update({ revoked_at: revokedAt })
    .eq("id", id)
    .eq("user_id", userId)
    .select("id, revoked_at")
    .maybeSingle();
}

const RECOVERY_SELECTS = [
  "id, user_id, tenant_id, key_id, prefix, hash, encrypted_secret, can_reveal, revoked_at",
  "id, user_id, key_id, prefix, hash, encrypted_secret, can_reveal, revoked_at",
  "id, user_id, tenant_id, key_id, prefix, hash, encrypted_secret, revoked_at",
  "id, user_id, key_id, prefix, hash, encrypted_secret, revoked_at",
] as const;

function missingColumn(error: PostgrestError | null, column: string): boolean {
  if (!error) return false;
  const msg = error.message.toLowerCase();
  return msg.includes(column.toLowerCase()) && msg.includes("does not exist");
}

function asRecoveryRow(row: Record<string, unknown>): ApiKeyRecoveryRow {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    tenant_id: typeof row.tenant_id === "string" ? row.tenant_id : null,
    key_id: String(row.key_id),
    prefix: String(row.prefix),
    hash: String(row.hash),
    encrypted_secret:
      typeof row.encrypted_secret === "string" ? row.encrypted_secret : null,
    can_reveal: typeof row.can_reveal === "boolean" ? row.can_reveal : null,
    revoked_at: typeof row.revoked_at === "string" ? row.revoked_at : null,
  };
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function selectRecovery(
  filter: "id" | "key_id",
  identifier: string
): Promise<{ data: ApiKeyRecoveryRow | null; error: PostgrestError | null }> {
  const sb = requireAdminClient();
  let lastError: PostgrestError | null = null;
  for (const columns of RECOVERY_SELECTS) {
    let query = sb
      .from("api_keys")
      .select(columns)
      .eq(filter, identifier);
    if (filter === "key_id") {
      query = query.order("created_at", { ascending: false }).limit(1);
    }
    const result = await query.maybeSingle();
    if (!result.error) {
      return {
        data: result.data
          ? asRecoveryRow(result.data as unknown as Record<string, unknown>)
          : null,
        error: null,
      };
    }
    lastError = result.error;
    if (
      !missingColumn(result.error, "tenant_id") &&
      !missingColumn(result.error, "can_reveal")
    ) {
      return { data: null, error: result.error };
    }
  }
  return { data: null, error: lastError };
}

/** One row by UUID, or the newest row for a key_id. Does not filter by owner. */
export async function findApiKeyForRecovery(
  identifier: string
): Promise<{ data: ApiKeyRecoveryRow | null; error: PostgrestError | null }> {
  const trimmed = identifier.trim();
  if (!trimmed) return { data: null, error: null };
  if (UUID_RE.test(trimmed)) {
    const byId = await selectRecovery("id", trimmed);
    if (byId.error || byId.data) return byId;
  }
  return selectRecovery("key_id", trimmed);
}

function sameIdentity(
  before: ApiKeyRecoveryRow,
  after: ApiKeyRecoveryRow
): boolean {
  return (
    before.id === after.id &&
    before.user_id === after.user_id &&
    (before.tenant_id ?? null) === (after.tenant_id ?? null) &&
    before.key_id === after.key_id &&
    before.prefix === after.prefix &&
    (before.revoked_at ?? null) === (after.revoked_at ?? null)
  );
}

/**
 * Replace hash and/or ciphertext for one owned row.
 * Optimistic lock is the previous hash. Identity columns are read back and
 * restored if a write changes them.
 */
export async function commitApiKeyVerifierPatch(args: {
  id: string;
  userId: string;
  expectedHash: string;
  patch: VerifierPatch;
}): Promise<
  | { ok: true; wrote: boolean }
  | { ok: false; code: "not_found" | "conflict" | "identity_changed" | "write_failed" }
> {
  const keys = Object.keys(args.patch);
  if (keys.length === 0) return { ok: true, wrote: false };

  const before = await selectRecovery("id", args.id);
  if (before.error) return { ok: false, code: "write_failed" };
  if (!before.data || before.data.user_id !== args.userId) {
    return { ok: false, code: "not_found" };
  }
  if (before.data.hash !== args.expectedHash) {
    return { ok: false, code: "conflict" };
  }

  const sb = requireAdminClient();
  const write = async (payload: VerifierPatch) =>
    sb
      .from("api_keys")
      .update(payload)
      .eq("id", args.id)
      .eq("user_id", args.userId)
      .eq("hash", args.expectedHash)
      .select("id")
      .maybeSingle();

  let written = await write(args.patch);
  if (written.error && missingColumn(written.error, "can_reveal") && "can_reveal" in args.patch) {
    const { can_reveal: _ignored, ...rest } = args.patch;
    written = await write(rest);
  }
  if (written.error || !written.data) {
    return { ok: false, code: written.error ? "write_failed" : "conflict" };
  }

  const after = await selectRecovery("id", args.id);
  if (after.error || !after.data) return { ok: false, code: "write_failed" };
  if (sameIdentity(before.data, after.data)) return { ok: true, wrote: true };

  await sb
    .from("api_keys")
    .update({
      hash: before.data.hash,
      encrypted_secret: before.data.encrypted_secret,
      ...(before.data.can_reveal === null
        ? {}
        : { can_reveal: before.data.can_reveal }),
    })
    .eq("id", args.id)
    .eq("user_id", args.userId)
    .eq("hash", after.data.hash);
  return { ok: false, code: "identity_changed" };
}
