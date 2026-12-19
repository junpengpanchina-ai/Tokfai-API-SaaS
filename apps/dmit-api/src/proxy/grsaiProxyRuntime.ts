import { randomUUID } from "node:crypto";

import { env } from "../env.js";
import { ApiError } from "../errors.js";
import { log } from "../logger.js";
import { supabase } from "../supabase.js";
import type { RechargePlanRateInput } from "../video/videoProfit.js";
import {
  buildProxyForwardBody,
  keepSellablePublicModels,
  planCatalogSync,
  refundStatus,
  reservedProxyPoints,
  settlementForUpstreamStatus,
  toSeoRecord,
  type CostUnit,
  type SyncedModel,
} from "./grsaiCatalog.js";

const SYNC_INTERVAL_MS = 10 * 60 * 1000;
let syncStarted = false;
let syncInFlight = false;

function rootBase(): string {
  return env.GRSAI_BASE_URL.replace(/\/+$/, "").replace(/\/v1$/, "");
}

async function loadPlans(): Promise<RechargePlanRateInput[]> {
  const { data } = await supabase().from("recharge_plans").select("amount_cents, credits, currency, enabled, visible, archived_at");
  return (data ?? []) as RechargePlanRateInput[];
}

export async function syncGrsaiCatalog(fetcher: typeof fetch = fetch): Promise<{ ok: boolean; upserted: number; delisted: number }> {
  if (syncInFlight) return { ok: false, upserted: 0, delisted: 0 };
  syncInFlight = true;
  let locked = false;
  try {
    const lock = await supabase().rpc("try_grsai_catalog_sync_lock");
    if (lock.error || lock.data !== true) return { ok: false, upserted: 0, delisted: 0 };
    locked = true;
    const response = await fetcher(`${rootBase()}/v1/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${env.GRSAI_API_KEY}` },
    });
    if (!response.ok) return { ok: false, upserted: 0, delisted: 0 };
    const parsed = (await response.json()) as { data?: Array<Record<string, unknown>> };
    const rows = Array.isArray(parsed.data) ? parsed.data : [];
    if (rows.length === 0) return { ok: false, upserted: 0, delisted: 0 };
    const { data: previous, error: readError } = await supabase().from("grsai_synced_models").select("model_id");
    if (readError) return { ok: false, upserted: 0, delisted: 0 };
    const plan = planCatalogSync(
      (previous ?? []).map((row) => String((row as { model_id: string }).model_id)),
      rows,
      await loadPlans()
    );
    const now = new Date().toISOString();
    if (plan.upserts.length) {
      const { error } = await supabase().from("grsai_synced_models").upsert(
        plan.upserts.map((model) => ({ ...model, synced_at: now })),
        { onConflict: "model_id" }
      );
      if (error) return { ok: false, upserted: 0, delisted: 0 };
    }
    if (plan.delisted.length) {
      const { error } = await supabase()
        .from("grsai_synced_models")
        .update({ upstream_status: "delisted", sellable: false, synced_at: now })
        .in("model_id", plan.delisted);
      if (error) return { ok: false, upserted: plan.upserts.length, delisted: 0 };
    }
    return { ok: true, upserted: plan.upserts.length, delisted: plan.delisted.length };
  } finally {
    if (locked) await supabase().rpc("release_grsai_catalog_sync_lock");
    syncInFlight = false;
  }
}

export function startGrsaiCatalogSyncLoop(): void {
  if (syncStarted) return;
  syncStarted = true;
  const run = () => {
    void syncGrsaiCatalog().then((result) => {
      if (!result.ok) log.warn("grsai_catalog_sync_skipped", { code: "grsai_catalog_sync_skipped" });
    }).catch(() => {
      log.warn("grsai_catalog_sync_skipped", { code: "grsai_catalog_sync_skipped" });
    });
  };
  run();
  setInterval(run, SYNC_INTERVAL_MS).unref();
}

export async function filterSyncedPublicModels<T extends { id: string }>(models: T[]): Promise<T[]> {
  const { data, error } = await supabase().from("grsai_synced_models").select("model_id, upstream_status, sellable");
  if (error || !data) return models;
  if (data.length === 0) return models;
  return keepSellablePublicModels(models, data as Array<Pick<SyncedModel, "model_id" | "upstream_status" | "sellable">>);
}

export async function listSeoCatalog(): Promise<Record<string, unknown>[]> {
  const { data, error } = await supabase()
    .from("grsai_synced_models")
    .select("model_id, display_name, owned_by, model_type, upstream_status, capabilities, sale_unit, sellable")
    .eq("sellable", true)
    .eq("upstream_status", "available")
    .order("model_id", { ascending: true });
  if (error || !data) return [];
  const { data: visibleRows } = await supabase().from("models").select("id, visible, enabled");
  const hidden = new Set(
    ((visibleRows ?? []) as Array<{ id: string; visible: boolean | null; enabled: boolean | null }>)
      .filter((row) => row.visible === false || row.enabled === false)
      .map((row) => row.id)
  );
  return (data as SyncedModel[])
    .filter((model) => model.sellable && model.upstream_status === "available" && !hidden.has(model.model_id))
    .map(toSeoRecord);
}

async function loadSyncedModel(modelId: string): Promise<SyncedModel | null> {
  const { data, error } = await supabase().from("grsai_synced_models").select("*").eq("model_id", modelId).maybeSingle();
  if (error || !data) return null;
  return data as SyncedModel;
}

export async function createProxyGeneration(input: {
  userId: string;
  apiKeyId: string | null;
  idempotencyKey: string;
  body: Record<string, unknown>;
  fetcher?: typeof fetch;
}): Promise<Record<string, unknown>> {
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(input.idempotencyKey)) {
    throw new ApiError({ status: 400, message: "Idempotency-Key is required.", code: "missing_idempotency_key" });
  }
  const forwarded = buildProxyForwardBody(input.body);
  if (!forwarded) throw new ApiError({ status: 400, message: "model is required.", code: "missing_model" });
  const modelId = String(forwarded.model);
  const model = await loadSyncedModel(modelId);
  if (!model) {
    throw new ApiError({ status: 404, message: "That model is not available on the generate proxy.", code: "model_not_found" });
  }
  if (model.upstream_status !== "available") {
    throw new ApiError({ status: 409, message: "That model is not available.", code: model.upstream_status });
  }
  if (model.sale_unit === "token" || model.model_type === "chat") {
    throw new ApiError({ status: 400, message: "Text models use the existing chat billing path.", code: "chat_uses_token_billing" });
  }
  if (!model.sellable || model.sale_points == null || model.sale_unit == null || model.cost_rmb == null) {
    throw new ApiError({ status: 400, message: "That model has no sellable cost.", code: "cost_missing" });
  }
  const duration = typeof input.body.duration === "number" ? input.body.duration : Number(input.body.duration);
  const points = reservedProxyPoints(Number(model.sale_points), model.sale_unit as CostUnit, Number.isFinite(duration) ? duration : null);
  if (points == null) throw new ApiError({ status: 400, message: "duration is required for this model.", code: "invalid_duration" });

  const jobId = randomUUID();
  const reserved = await supabase().rpc("reserve_grsai_proxy_credits", {
    p_user_id: input.userId,
    p_api_key_id: input.apiKeyId,
    p_model_id: modelId,
    p_idempotency_key: input.idempotencyKey,
    p_points: points,
    p_sale_unit: model.sale_unit,
    p_job_id: jobId,
  });
  if (reserved.error) {
    const message = reserved.error.message ?? "";
    if (message.includes("insufficient_credits")) throw new ApiError({ status: 402, message: "Not enough credits.", code: "insufficient_credits" });
    if (message.includes("model_not_sellable")) throw new ApiError({ status: 400, message: "That model has no sellable cost.", code: "cost_missing" });
    throw new ApiError({ status: 400, message: "Generation was not reserved.", code: "proxy_reserve_failed" });
  }
  const payload = reserved.data as { id?: string; replayed?: boolean; upstream_job_id?: string | null; status?: string };
  if (payload.replayed) {
    const existing = await supabase().from("grsai_proxy_jobs").select("result_payload, upstream_job_id, status").eq("id", payload.id ?? "").maybeSingle();
    const stored = existing.data?.result_payload;
    if (stored && typeof stored === "object") return stored as Record<string, unknown>;
    return { id: payload.upstream_job_id ?? payload.id, status: payload.status ?? "reserved", replayed: true };
  }

  const fetcher = input.fetcher ?? fetch;
  let upstreamBody: Record<string, unknown> = {};
  try {
    const response = await fetcher(`${rootBase()}/v1/api/generate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GRSAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(forwarded),
    });
    upstreamBody = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      await supabase().rpc("refund_grsai_proxy_credits", {
        p_job_id: jobId,
        p_status: "failed",
        p_error_code: "upstream_submit_failed",
        p_result: upstreamBody,
      });
      throw new ApiError({ status: 502, message: "Upstream generation failed.", code: "upstream_submit_failed" });
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError({ status: 502, message: "Upstream generation status is unknown.", code: "upstream_submit_unknown" });
  }

  const upstreamId = typeof upstreamBody.id === "string" ? upstreamBody.id : null;
  const status = typeof upstreamBody.status === "string" ? upstreamBody.status : "running";
  await supabase().from("grsai_proxy_jobs").update({ upstream_job_id: upstreamId, status: "submitted", result_payload: upstreamBody }).eq("id", jobId);
  const decision = settlementForUpstreamStatus(status);
  if (decision === "charge") {
    await supabase().rpc("settle_grsai_proxy_credits", { p_job_id: jobId, p_upstream_job_id: upstreamId, p_result: upstreamBody });
  } else if (decision === "refund") {
    await supabase().rpc("refund_grsai_proxy_credits", {
      p_job_id: jobId,
      p_status: refundStatus(status),
      p_error_code: refundStatus(status),
      p_result: upstreamBody,
    });
  }
  return { ...upstreamBody, id: upstreamId ?? jobId };
}

export async function readProxyResult(input: {
  userId: string;
  id: string;
  fetcher?: typeof fetch;
}): Promise<Record<string, unknown>> {
  const id = input.id.trim();
  if (!id) throw new ApiError({ status: 400, message: "id is required.", code: "missing_id" });
  const byUpstream = await supabase().from("grsai_proxy_jobs").select("*").eq("user_id", input.userId).eq("upstream_job_id", id).maybeSingle();
  const byLocal = byUpstream.data
    ? byUpstream
    : await supabase().from("grsai_proxy_jobs").select("*").eq("user_id", input.userId).eq("id", id).maybeSingle();
  const byRequest = byLocal.data
    ? byLocal
    : await supabase().from("grsai_proxy_jobs").select("*").eq("user_id", input.userId).eq("idempotency_key", id).maybeSingle();
  const job = byRequest.data as {
    id: string;
    upstream_job_id: string | null;
    status: string;
    settled_at: string | null;
    result_payload: Record<string, unknown> | null;
  } | null;
  if (!job) throw new ApiError({ status: 404, message: "Result was not found.", code: "result_not_found" });
  if (job.settled_at && job.result_payload) return job.result_payload;
  if (!job.upstream_job_id) return job.result_payload ?? { id: job.id, status: job.status };

  const upstreamId = job.upstream_job_id;
  const fetcher = input.fetcher ?? fetch;
  const response = await fetcher(`${rootBase()}/v1/api/result?id=${encodeURIComponent(upstreamId)}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${env.GRSAI_API_KEY}` },
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) return { id: upstreamId, status: "running" };
  const status = typeof body.status === "string" ? body.status : "running";
  const decision = settlementForUpstreamStatus(status);
  if (decision === "charge") {
    await supabase().rpc("settle_grsai_proxy_credits", { p_job_id: job.id, p_upstream_job_id: upstreamId, p_result: body });
  } else if (decision === "refund") {
    await supabase().rpc("refund_grsai_proxy_credits", {
      p_job_id: job.id,
      p_status: refundStatus(status),
      p_error_code: refundStatus(status),
      p_result: body,
    });
  } else {
    await supabase().from("grsai_proxy_jobs").update({ status: "running", result_payload: body }).eq("id", job.id);
  }
  return body;
}
