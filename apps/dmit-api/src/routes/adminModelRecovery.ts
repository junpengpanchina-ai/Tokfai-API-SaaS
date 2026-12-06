import { randomUUID } from "node:crypto";

import { env } from "../env.js";
import {
  completeAdminAuditLog,
  recordAdminAuditLog,
  updateAdminAuditClaim,
} from "../lib/adminAuditLog.js";
import { supabase } from "../supabase.js";
import {
  childAuditBasis,
  claimIsStale,
  classifyUpstreamModels,
  deriveBulkAuditKey,
  normalizeImportedModelType,
  fetchUpstreamModelList,
  runIdempotentBulk,
  type BulkActionName,
  type BulkAuditStore,
  type BulkRunResult,
  type BulkWriteMeta,
  type CatalogRecoveryRepo,
  type RecoveryModel,
  type RecoveryModelType,
  type StoredBulkAudit,
} from "../catalog/modelCatalogRecovery.js";
import type { AdminModelWriteContext } from "./adminModels.js";
import {
  createAdminModel,
  getAdminModelById,
  loadModelFlagSnapshot,
  updateAdminModel,
  type AdminModelListItem,
} from "./adminModels.js";

const BULK_ACTIONS = new Set<BulkActionName>([
  "import",
  "publish",
  "unlist",
  "disable",
  "archive",
  "restore",
]);

function asModelType(value: string | null | undefined): RecoveryModelType {
  if (value === "image" || value === "video" || value === "chat") return value;
  return "other";
}

function toRecoveryModel(
  row: AdminModelListItem,
  snapshot: RecoveryModel["snapshot"]
): RecoveryModel {
  return {
    id: row.id,
    display_name: row.display_name ?? row.id,
    provider: row.provider ?? "tokfai",
    model_type: asModelType(row.model_type),
    enabled: row.enabled === true,
    visible: row.visible === true,
    pricing_enabled: row.pricing_enabled === true,
    pricing_visible: row.pricing_visible === true,
    input_credits_per_million_tokens: row.input_credits_per_million_tokens ?? 0,
    output_credits_per_million_tokens: row.output_credits_per_million_tokens ?? 0,
    image_credits_per_generation: row.image_credits_per_generation ?? 0,
    snapshot,
  };
}

function childWriteContext(
  ctx: AdminModelWriteContext,
  meta: BulkWriteMeta | undefined,
  modelId: string
): AdminModelWriteContext {
  if (!meta) return { ...ctx, idempotencyKey: "", auditKeys: undefined };
  const bulkKey = ctx.idempotencyKey.trim();
  if (!bulkKey) throw new Error("missing_bulk_audit_basis");
  return {
    ...ctx,
    idempotencyKey: "",
    auditKeys: {
      model: deriveBulkAuditKey({
        bulkKey,
        action: meta.action,
        modelId,
        index: meta.index,
        phase: "model",
      }),
      pricing: deriveBulkAuditKey({
        bulkKey,
        action: meta.action,
        modelId,
        index: meta.index,
        phase: "pricing",
      }),
    },
  };
}

export function recoveryRepo(ctx: AdminModelWriteContext): CatalogRecoveryRepo {
  return {
    async get(id) {
      const row = await getAdminModelById(id);
      if (!row) return null;
      return toRecoveryModel(row, await loadModelFlagSnapshot(id));
    },
    async insertImported(model, meta) {
      const result = await createAdminModel(
        {
          id: model.id,
          display_name: model.display_name,
          provider: model.provider,
          model_type: model.model_type === "other" ? "chat" : model.model_type,
          enabled: false,
          visible: false,
          pricing_enabled: false,
          pricing_visible: false,
          input_credits_per_million_tokens: 0,
          output_credits_per_million_tokens: 0,
          image_credits_per_generation: 0,
        },
        childWriteContext(ctx, meta, model.id)
      );
      if (!result.ok) throw new Error(result.error);
    },
    async save(model, meta) {
      const result = await updateAdminModel(
        model.id,
        {
          enabled: model.enabled,
          visible: model.visible,
          pricing_enabled: model.pricing_enabled,
          pricing_visible: model.pricing_visible,
          recovery_action: meta?.action,
        },
        childWriteContext(ctx, meta, model.id)
      );
      if (!result.ok) throw new Error(result.error);
    },
  };
}

function claimPayload(token: string): Record<string, unknown> {
  return {
    phase: "bulk",
    claim_token: token,
    claimed_at: new Date().toISOString(),
  };
}

function supabaseAuditStore(ctx: AdminModelWriteContext): BulkAuditStore {
  async function readClaim(key: string): Promise<StoredBulkAudit | null> {
    const { data, error } = await supabase()
      .from("admin_audit_logs")
      .select("status, action, resource_id, result_payload")
      .eq("actor_user_id", ctx.adminUser.userId)
      .eq("idempotency_key", key)
      .maybeSingle();
    if (error || !data) return null;
    const payload = data.result_payload as {
      bulk?: BulkRunResult;
      claim_token?: string;
      claimed_at?: string;
    } | null;
    const status = data.status;
    if (status !== "pending" && status !== "succeeded" && status !== "failed") {
      return null;
    }
    return {
      key,
      action: String(data.action),
      resourceId: String(data.resource_id),
      phase: "bulk",
      status,
      bulk: payload?.bulk,
      claimToken: payload?.claim_token ?? null,
      claimedAt: payload?.claimed_at ?? null,
    };
  }

  async function takeover(existing: StoredBulkAudit, token: string): Promise<boolean> {
    return updateAdminAuditClaim({
      actorUserId: ctx.adminUser.userId,
      idempotencyKey: existing.key,
      expectedStatus: existing.status === "failed" ? "failed" : "pending",
      expectedToken: existing.claimToken ?? null,
      expectedClaimedAt: existing.claimedAt ?? null,
      nextStatus: "pending",
      nextPayload: claimPayload(token),
    });
  }

  return {
    async acquire(record) {
      const token = randomUUID();
      const existing = await readClaim(record.key);
      if (existing?.status === "succeeded" && existing.bulk) {
        return { state: "replay", bulk: existing.bulk };
      }
      if (existing?.status === "pending" && !claimIsStale(existing.claimedAt)) {
        return { state: "busy" };
      }
      if (!existing) {
        const written = await recordAdminAuditLog({
          actorUserId: ctx.adminUser.userId,
          actorEmail: ctx.adminUser.email,
          action: record.action,
          resourceType: "models",
          resourceId: "bulk",
          requestPayload: { phase: "bulk" },
          status: "pending",
          resultPayload: claimPayload(token),
          ipAddress: ctx.ipAddress,
          userAgent: ctx.userAgent,
          idempotencyKey: record.key,
        });
        if (written.ok) return { state: "acquired", token };
        if (!written.duplicate) throw new Error("bulk_audit_failed");
        const again = await readClaim(record.key);
        if (again?.status === "succeeded" && again.bulk) {
          return { state: "replay", bulk: again.bulk };
        }
        if (!again || (again.status === "pending" && !claimIsStale(again.claimedAt))) {
          return { state: "busy" };
        }
        const took = await takeover(again, token);
        return took ? { state: "acquired", token } : { state: "busy" };
      }
      const took = await takeover(existing, token);
      return took ? { state: "acquired", token } : { state: "busy" };
    },
    async renew(key, token) {
      return updateAdminAuditClaim({
        actorUserId: ctx.adminUser.userId,
        idempotencyKey: key,
        expectedStatus: "pending",
        expectedToken: token,
        expectedClaimedAt: null,
        nextStatus: "pending",
        nextPayload: claimPayload(token),
      });
    },
    async complete(key, bulk, token) {
      return completeAdminAuditLog({
        actorUserId: ctx.adminUser.userId,
        idempotencyKey: key,
        claimToken: token,
        resultPayload: { bulk, claim_token: token },
      });
    },
    async abandon(key, token) {
      const current = await readClaim(key);
      await updateAdminAuditClaim({
        actorUserId: ctx.adminUser.userId,
        idempotencyKey: key,
        expectedStatus: "pending",
        expectedToken: token,
        expectedClaimedAt: current?.claimedAt ?? null,
        nextStatus: "failed",
        nextPayload: {
          phase: "bulk",
          claim_token: token,
          claimed_at: current?.claimedAt ?? new Date().toISOString(),
          abandoned: true,
        },
      });
    },
  };
}

export async function previewUpstreamCatalog(provider: string): Promise<
  | {
      ok: true;
      provider: string;
      counts: Record<string, number>;
      items: ReturnType<typeof classifyUpstreamModels>;
    }
  | { ok: false; error: "unsupported_provider" | "upstream_not_configured" | "upstream_unavailable" }
> {
  if (provider !== "grsai") return { ok: false, error: "unsupported_provider" };
  const fetched = await fetchUpstreamModelList({
    baseUrl: env.GRSAI_BASE_URL,
    apiKey: env.GRSAI_API_KEY,
  });
  if (!fetched.ok) return fetched;

  const { data, error } = await supabase()
    .from("models")
    .select("id, display_name, provider");
  if (error) {
    return { ok: false, error: "upstream_unavailable" };
  }
  const items = classifyUpstreamModels(
    fetched.models,
    (data ?? []) as Array<{
      id: string;
      display_name: string | null;
      provider: string | null;
    }>
  );
  const counts = {
    upstream_only: 0,
    existing: 0,
    changed: 0,
    local_only: 0,
    invalid: 0,
  };
  for (const item of items) counts[item.diff] += 1;
  return { ok: true, provider, counts, items };
}

export async function runAdminModelBulk(args: {
  action: string;
  ids: string[];
  models?: Array<Record<string, unknown>>;
  dryRun: boolean;
  idempotencyKey: string;
  ctx: AdminModelWriteContext;
}): Promise<
  | { ok: true; result: BulkRunResult; replayed: boolean }
  | { ok: false; status: 400 | 409 | 500; error: string }
> {
  if (!BULK_ACTIONS.has(args.action as BulkActionName)) {
    return { ok: false, status: 400, error: "invalid_bulk_action" };
  }
  const action = args.action as BulkActionName;
  if (!Array.isArray(args.ids) || args.ids.length === 0) {
    return { ok: false, status: 400, error: "empty_bulk" };
  }

  const drafts: RecoveryModel[] = (args.models ?? []).map((row) => ({
    id: String(row.id ?? ""),
    display_name: typeof row.display_name === "string" ? row.display_name : String(row.id ?? ""),
    provider: typeof row.provider === "string" ? row.provider : "grsai",
    model_type: normalizeImportedModelType(row.model_type),
    enabled: false,
    visible: false,
    pricing_enabled: false,
    pricing_visible: false,
    input_credits_per_million_tokens: 0,
    output_credits_per_million_tokens: 0,
    image_credits_per_generation: 0,
    snapshot: null,
  }));

  let outcome: Awaited<ReturnType<typeof runIdempotentBulk>>;
  try {
    outcome = await runIdempotentBulk({
      bulkKey: args.idempotencyKey,
      action,
      ids: args.ids,
      drafts,
      dryRun: args.dryRun,
      repo: recoveryRepo({
        ...args.ctx,
        idempotencyKey: childAuditBasis(args.idempotencyKey, randomUUID()),
      }),
      audits: supabaseAuditStore(args.ctx),
    });
  } catch {
    return { ok: false, status: 500, error: "bulk_audit_failed" };
  }
  if (!outcome.ok) {
    return {
      ok: false,
      status: outcome.error === "idempotency_in_progress" ? 409 : outcome.error === "bulk_audit_failed" ? 500 : 400,
      error: outcome.error,
    };
  }

  return { ok: true, result: outcome.result, replayed: outcome.replayed };
}
