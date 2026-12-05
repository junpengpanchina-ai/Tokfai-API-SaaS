import { env } from "../env.js";
import { recordAdminAuditLog } from "../lib/adminAuditLog.js";
import { supabase } from "../supabase.js";
import {
  classifyUpstreamModels,
  fetchUpstreamModelList,
  runBulkAction,
  type BulkActionName,
  type BulkRunResult,
  type CatalogRecoveryRepo,
  type RecoveryModel,
  type RecoveryModelType,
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
    input_credits_per_million_tokens: row.input_credits_per_million_tokens ?? 0,
    output_credits_per_million_tokens: row.output_credits_per_million_tokens ?? 0,
    image_credits_per_generation: row.image_credits_per_generation ?? 0,
    snapshot,
  };
}

export function recoveryRepo(ctx: AdminModelWriteContext): CatalogRecoveryRepo {
  return {
    async get(id) {
      const row = await getAdminModelById(id);
      if (!row) return null;
      return toRecoveryModel(row, await loadModelFlagSnapshot(id));
    },
    async insertImported(model) {
      const result = await createAdminModel(
        {
          id: model.id,
          display_name: model.display_name,
          provider: model.provider,
          model_type: model.model_type === "other" ? "chat" : model.model_type,
          enabled: false,
          visible: false,
          pricing_enabled: false,
          input_credits_per_million_tokens: 0,
          output_credits_per_million_tokens: 0,
          image_credits_per_generation: 0,
        },
        ctx
      );
      if (!result.ok) throw new Error(result.error);
    },
    async save(model) {
      const result = await updateAdminModel(
        model.id,
        {
          enabled: model.enabled,
          visible: model.visible,
          pricing_enabled: model.pricing_enabled,
        },
        ctx
      );
      if (!result.ok) throw new Error(result.error);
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

async function readIdempotentResult(
  actorUserId: string,
  idempotencyKey: string
): Promise<BulkRunResult | null> {
  const { data, error } = await supabase()
    .from("admin_audit_logs")
    .select("result_payload")
    .eq("actor_user_id", actorUserId)
    .eq("idempotency_key", idempotencyKey)
    .eq("status", "succeeded")
    .maybeSingle();
  if (error || !data?.result_payload) return null;
  const payload = data.result_payload as { bulk?: BulkRunResult };
  return payload.bulk ?? null;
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
  | { ok: false; status: 400; error: string }
> {
  if (!BULK_ACTIONS.has(args.action as BulkActionName)) {
    return { ok: false, status: 400, error: "invalid_bulk_action" };
  }
  const action = args.action as BulkActionName;
  if (!Array.isArray(args.ids) || args.ids.length === 0) {
    return { ok: false, status: 400, error: "empty_bulk" };
  }

  const existing = args.idempotencyKey
    ? await readIdempotentResult(args.ctx.adminUser.userId, args.idempotencyKey)
    : null;
  if (existing) return { ok: true, result: existing, replayed: true };

  const drafts: RecoveryModel[] = (args.models ?? []).map((row) => ({
    id: String(row.id ?? ""),
    display_name: typeof row.display_name === "string" ? row.display_name : String(row.id ?? ""),
    provider: typeof row.provider === "string" ? row.provider : "grsai",
    model_type: row.model_type === "image" ? "image" : "chat",
    enabled: false,
    visible: false,
    pricing_enabled: false,
    input_credits_per_million_tokens: 0,
    output_credits_per_million_tokens: 0,
    image_credits_per_generation: 0,
    snapshot: null,
  }));

  const outcome = await runBulkAction({
    action,
    ids: args.ids,
    drafts,
    dryRun: args.dryRun,
    repo: recoveryRepo(args.ctx),
  });
  if ("error" in outcome) {
    return { ok: false, status: 400, error: outcome.error };
  }

  await recordAdminAuditLog({
    actorUserId: args.ctx.adminUser.userId,
    actorEmail: args.ctx.adminUser.email,
    action: action === "import" ? "models.bulk_import" : "models.bulk_action",
    resourceType: "models",
    resourceId: "bulk",
    requestPayload: {
      action,
      dry_run: args.dryRun,
      count: args.ids.length,
    },
    status: "succeeded",
    resultPayload: { bulk: outcome },
    ipAddress: args.ctx.ipAddress,
    userAgent: args.ctx.userAgent,
    idempotencyKey: args.idempotencyKey,
  });

  return { ok: true, result: outcome, replayed: false };
}
