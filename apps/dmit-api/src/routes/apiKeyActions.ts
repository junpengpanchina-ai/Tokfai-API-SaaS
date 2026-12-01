import type { Context } from "hono";

import { maskApiKeyId } from "../auth/apiKey.js";
import {
  classifyReveal,
  ownershipDecision,
  planOwnerRebind,
  recoveryError,
  type ApiKeyRecoveryRow,
  type RecoveryError,
} from "../auth/apiKeyRecovery.js";
import { env } from "../env.js";
import { ApiError, type ErrorType } from "../errors.js";
import { log } from "../logger.js";
import { isSupabaseAdminConfigured } from "../supabase.js";
import {
  apiKeysAdminConfigError,
  commitApiKeyVerifierPatch,
  findApiKeyForRecovery,
  revokeApiKeyRow,
} from "../lib/apiKeysDb.js";
import type { AuthedUser } from "../types.js";

const RESERVED_ROUTE_IDS = new Set(["revoke", "reveal", "rebind"]);

function authedUser(c: { get: (key: never) => unknown }): AuthedUser {
  return c.get("user" as never) as AuthedUser;
}

function truncateDbError(message: string, max = 180): string {
  const trimmed = message.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

export interface DbErrorInfo {
  message?: string;
  code?: string;
}

export async function readApiKeyId(c: Context): Promise<string> {
  const paramId = c.req.param("id")?.trim();
  if (paramId && !RESERVED_ROUTE_IDS.has(paramId)) return paramId;

  const body = (await c.req.json().catch(() => null)) as
    | { id?: unknown; key_id?: unknown }
    | null;

  if (typeof body?.id === "string") {
    const trimmed = body.id.trim();
    if (trimmed) return trimmed;
  }
  if (typeof body?.key_id === "string") {
    const trimmed = body.key_id.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function errorTypeForStatus(status: number): ErrorType {
  if (status === 401 || status === 403) return "auth_error";
  if (status === 404) return "not_found";
  if (status >= 500) return "server_error";
  return "invalid_request_error";
}

function throwRecovery(spec: RecoveryError): never {
  throw new ApiError({
    status: spec.status,
    message: spec.publicMessage,
    publicMessage: spec.publicMessage,
    code: spec.code,
    type: errorTypeForStatus(spec.status),
  });
}

async function loadRecoveryRow(
  actorUserId: string,
  identifier: string
): Promise<ApiKeyRecoveryRow> {
  if (!isSupabaseAdminConfigured()) {
    throw apiKeysAdminConfigError();
  }
  const { data, error } = await findApiKeyForRecovery(identifier);
  if (error) {
    throw ApiError.internal(
      `Failed to resolve API key: ${error.message}`,
      "api_key_resolve_failed"
    );
  }
  const access = ownershipDecision(actorUserId, data);
  if (access === "missing") throwRecovery(recoveryError("api_key_not_found"));
  if (access === "forbidden") throwRecovery(recoveryError("api_key_forbidden"));
  return data!;
}

export async function revokeApiKey(c: Context, id: string) {
  const user = authedUser(c);
  if (!id) {
    throw ApiError.badRequest("Missing API key id.", "missing_api_key_id");
  }

  const owner = await loadRecoveryRow(user.id, id);

  const revokedAt = new Date().toISOString();
  const { data, error } = await revokeApiKeyRow(owner.id, user.id, revokedAt);

  if (error) {
    log.warn("revoke_api_key_failed", {
      userId: user.id,
      code: "api_key_revoke_failed",
      keyId: maskApiKeyId(owner.id),
      dbErrorMessage: truncateDbError(error.message),
      message: "Failed to revoke API key.",
    });
    throw ApiError.internal(
      `Failed to revoke API key: ${error.message}`,
      "api_key_revoke_failed"
    );
  }
  if (!data) {
    log.warn("revoke_api_key_failed", {
      userId: user.id,
      code: "api_key_not_found",
      keyId: maskApiKeyId(owner.id),
      message: "API key not found after resolve.",
    });
    throw ApiError.notFound("API key not found.", "api_key_not_found");
  }

  return c.json({
    ok: true,
    api_key: {
      id: data.id,
      status: "revoked" as const,
      revoked_at: data.revoked_at ?? revokedAt,
    },
    data: {
      id: data.id,
      status: "revoked" as const,
      revoked_at: data.revoked_at ?? revokedAt,
    },
  });
}

export async function revealApiKey(c: Context, id: string) {
  const user = authedUser(c);
  if (!id) {
    throw ApiError.badRequest("Missing API key id.", "missing_api_key_id");
  }

  const owner = await loadRecoveryRow(user.id, id);
  const revealed = classifyReveal({
    revokedAt: owner.revoked_at,
    encryptedSecret: owner.encrypted_secret,
    encryptionSecret: env.TOKFAI_KEY_ENCRYPTION_SECRET,
  });
  if (revealed.ok === false) {
    log.warn("api_key_reveal_rejected", {
      userId: user.id,
      code: revealed.code,
      keyId: maskApiKeyId(owner.id),
      reason: revealed.logReason,
      message: "API key reveal rejected.",
    });
    throwRecovery(revealed);
  }

  return c.json({
    api_key: {
      id: owner.id,
      secret: revealed.secret,
    },
    secret: revealed.secret,
  });
}

export async function rebindApiKey(c: Context) {
  const user = authedUser(c);
  const body = (await c.req.json().catch(() => null)) as
    | { id?: unknown; key_id?: unknown; secret?: unknown; prefix?: unknown }
    | null;
  const secret = typeof body?.secret === "string" ? body.secret : "";
  const id =
    (typeof body?.id === "string" && body.id.trim()) ||
    (typeof body?.key_id === "string" && body.key_id.trim()) ||
    "";

  if (typeof body?.secret !== "string") {
    throwRecovery({
      ...recoveryError("key_format_rejected"),
      formatReason: "empty",
    });
  }
  if (!id || RESERVED_ROUTE_IDS.has(id)) {
    throw ApiError.badRequest("Missing API key id.", "missing_api_key_id");
  }

  const owner = await loadRecoveryRow(user.id, id);
  const plan = planOwnerRebind({
    row: owner,
    presentedKey: secret,
    currentPepper: env.TOKEN_PEPPER,
    currentEncryptionSecret: env.TOKFAI_KEY_ENCRYPTION_SECRET,
  });
  if (plan.ok === false) {
    log.warn("api_key_rebind_rejected", {
      userId: user.id,
      code: plan.code,
      keyId: maskApiKeyId(owner.id),
      formatReason: plan.formatReason,
      message: "API key rebind rejected.",
    });
    throwRecovery(plan);
  }

  if (plan.changed) {
    const written = await commitApiKeyVerifierPatch({
      id: owner.id,
      userId: user.id,
      expectedHash: owner.hash,
      patch: plan.patch,
    });
    if (!written.ok) {
      log.warn("api_key_rebind_rejected", {
        userId: user.id,
        code: written.code,
        keyId: maskApiKeyId(owner.id),
        message: "API key rebind was not written.",
      });
      throwRecovery(
        written.code === "not_found"
          ? recoveryError("api_key_not_found")
          : recoveryError("key_material_conflict")
      );
    }
  }

  return c.json({
    ok: true,
    proof: plan.proof,
    changed: plan.changed,
    api_key: {
      id: owner.id,
      key_id: owner.key_id,
      prefix: owner.prefix,
    },
  });
}

export function logCreateApiKeyFailed(
  userId: string,
  errorCode: string,
  dbError?: DbErrorInfo | string
) {
  const info =
    typeof dbError === "string"
      ? { message: dbError }
      : dbError;
  const dbErrorMessage = info?.message
    ? truncateDbError(info.message)
    : undefined;
  const dbErrorCode =
    info && "code" in info && typeof info.code === "string"
      ? info.code
      : undefined;

  log.error("create_api_key_failed", {
    userId,
    code: errorCode,
    dbErrorMessage,
    message: dbErrorCode
      ? `Failed to create API key (db_code=${dbErrorCode}).`
      : "Failed to create API key.",
  });
}
