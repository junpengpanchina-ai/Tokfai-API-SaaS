import { randomUUID } from "node:crypto";

import { ApiError } from "../errors.js";
import { recordAdminAuditLog } from "../lib/adminAuditLog.js";
import { supabase } from "../supabase.js";
import { isSellableVariant, isSellableVideoModel, videoListItem, videoMargin } from "./videoCatalog.js";
import { createVideoGrsaiClient, hashPrompt, videoGenerationEnabled, videoUpstreamConfigured, type VideoGenerateRequest } from "./videoGrsaiAdapter.js";
import { reconcileVideoBatch } from "./videoJobReconciler.js";
import {
  chargedPointsForSuccess,
  publicCredits,
  reservePoints,
  VIDEO_RESULT_TTL_MS,
  type VideoJob,
  type VideoJobStatus,
  type VideoLedgerEntry,
  type VideoSaleUnit,
  type VideoVariant,
} from "./videoMachine.js";
import { assertCreateInput, type VideoCreateCommand } from "./videoOrchestrator.js";

type VariantRow = {
  id: string;
  model_id: string;
  variant_key: string;
  provider: "grsai";
  resolution: "480p" | "768p" | "1080p";
  min_duration_seconds: number;
  max_duration_seconds: number;
  supports_text: boolean;
  supports_first_frame: boolean;
  supports_reference_image: boolean;
  supports_audio: boolean;
  sale_unit: VideoSaleUnit;
  sale_points_per_unit: number;
  enabled: boolean;
};

type JobRow = VariantRow extends never ? never : {
  id: string;
  user_id: string;
  api_key_id: string | null;
  model_id: string;
  variant_id: string;
  idempotency_key: string;
  provider: "grsai";
  upstream_job_id: string | null;
  status: VideoJobStatus;
  requested_duration_seconds: number;
  billable_units: number;
  reserved_points: number | string;
  charged_points: number | string;
  refunded_points: number | string;
  result_url: string | null;
  result_expires_at: string | null;
  error_code: string | null;
  provider_status: string | null;
  progress: number | null;
  prompt_hash: string;
  sale_unit: VideoSaleUnit;
  sale_points_per_unit: number | string;
  created_at: string;
  submitted_at: string | null;
  completed_at: string | null;
  failed_at: string | null;
  settled_at: string | null;
};

const IDEMPOTENCY = /^[A-Za-z0-9._:-]{8,128}$/;

function num(value: number | string | null | undefined): number {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toJob(row: JobRow): VideoJob {
  return {
    ...row,
    reserved_points: num(row.reserved_points),
    charged_points: num(row.charged_points),
    refunded_points: num(row.refunded_points),
    sale_points_per_unit: num(row.sale_points_per_unit),
  };
}

function client() {
  const baseUrl = process.env.VIDEO_GRSAI_API_BASE?.trim() ?? "";
  const apiKey = process.env.VIDEO_GRSAI_API_KEY?.trim() ?? "";
  if (!baseUrl || !apiKey) throw new ApiError({ status: 503, message: "Video upstream is not configured.", code: "video_upstream_unconfigured" });
  return createVideoGrsaiClient({ baseUrl, apiKey });
}

export function publicVideoJob(job: VideoJob, variantKey: string) {
  const credits = publicCredits(job);
  return {
    id: job.id,
    object: "video.generation",
    status: job.status,
    progress: job.progress,
    model: job.model_id,
    variant: variantKey,
    created_at: job.created_at,
    result_url: job.status === "succeeded" ? job.result_url : null,
    result_expires_at: job.status === "succeeded" ? job.result_expires_at : null,
    error: job.error_code ? { code: job.error_code, message: "Video generation did not complete." } : null,
    ...credits,
    request_id: job.id,
  };
}

async function loadVariant(modelId: string, resolution: string): Promise<VideoVariant | null> {
  const { data, error } = await supabase()
    .from("video_model_variants")
    .select("*")
    .eq("model_id", modelId)
    .eq("resolution", resolution)
    .eq("enabled", true)
    .maybeSingle();
  if (error || !data) return null;
  const { data: model } = await supabase().from("models").select("model_type").eq("id", modelId).maybeSingle();
  const row = data as VariantRow;
  return { ...row, sale_points_per_unit: num(row.sale_points_per_unit), model_type: (model?.model_type as string | null) ?? null };
}

export async function createCustomerVideo(input: {
  userId: string;
  apiKeyId: string | null;
  idempotencyKey: string;
  body: Record<string, unknown>;
}): Promise<ReturnType<typeof publicVideoJob>> {
  if (!videoGenerationEnabled()) {
    throw new ApiError({ status: 404, message: "Video generation is not enabled.", code: "video_route_disabled" });
  }
  if (!IDEMPOTENCY.test(input.idempotencyKey)) {
    throw new ApiError({ status: 400, message: "Idempotency-Key is required.", code: "missing_idempotency_key" });
  }
  const model = String(input.body.model ?? "").trim();
  const resolution = String(input.body.resolution ?? "").trim();
  const duration = Number(input.body.duration);
  const variant = await loadVariant(model, resolution);
  if (!variant || !isSellableVariant(variant)) {
    throw new ApiError({ status: 400, message: "That video specification is not for sale.", code: "variant_not_found" });
  }
  const command: VideoCreateCommand = {
    userId: input.userId,
    apiKeyId: input.apiKeyId,
    idempotencyKey: input.idempotencyKey,
    variant,
    requestId: randomUUID(),
    model,
    prompt: String(input.body.prompt ?? ""),
    aspectRatio: input.body.aspect_ratio === "portrait" || input.body.aspect_ratio === "landscape" ? input.body.aspect_ratio : "landscape",
    resolution: variant.resolution,
    duration,
    firstFrameUrl: typeof input.body.first_frame_url === "string" ? input.body.first_frame_url : null,
    lastFrameUrl: typeof input.body.last_frame_url === "string" ? input.body.last_frame_url : null,
    referenceImageUrl: typeof input.body.reference_image_url === "string" ? input.body.reference_image_url : null,
    audioUrl: typeof input.body.audio === "string" ? input.body.audio : null,
  };
  if (input.body.aspect_ratio !== "portrait" && input.body.aspect_ratio !== "landscape") {
    throw new ApiError({ status: 400, message: "aspect_ratio must be portrait or landscape.", code: "invalid_aspect_ratio" });
  }
  try {
    assertCreateInput(command);
  } catch (error) {
    const code = error instanceof Error ? error.message : "invalid_request";
    throw new ApiError({ status: 400, message: "Video request is not valid for this specification.", code });
  }
  const points = reservePoints(variant, duration);
  const reserved = await supabase().rpc("reserve_video_credits", {
    p_user_id: input.userId,
    p_api_key_id: input.apiKeyId,
    p_model_id: model,
    p_variant_id: variant.id,
    p_idempotency_key: input.idempotencyKey,
    p_duration: duration,
    p_points: points,
    p_prompt_hash: hashPrompt(command.prompt),
    p_job_id: command.requestId,
  });
  if (reserved.error) {
    const message = reserved.error.message ?? "";
    if (message.includes("insufficient_credits")) {
      throw new ApiError({ status: 402, message: "Not enough credits.", code: "insufficient_credits" });
    }
    throw new ApiError({ status: 400, message: "Video request was not reserved.", code: "video_reserve_failed" });
  }
  const payload = reserved.data as { id?: string; replayed?: boolean };
  const jobId = payload.id ?? command.requestId;
  if (payload.replayed) return readOwned(input.userId, jobId, variant.variant_key);
  const upstreamInput: VideoGenerateRequest = command;
  try {
    const submitted = await client().submit(upstreamInput, jobId);
    await supabase()
      .from("video_generation_jobs")
      .update({ status: "submitted", upstream_job_id: submitted.upstreamJobId, provider_status: submitted.providerStatus, submitted_at: new Date().toISOString() })
      .eq("id", jobId);
  } catch (error) {
    const definite = Boolean(error && typeof error === "object" && (error as { definite?: boolean }).definite);
    if (!definite) {
      await supabase().from("video_generation_jobs").update({ status: "manual_review", error_code: "upstream_submit_unknown" }).eq("id", jobId);
    } else {
      await supabase().rpc("refund_video_credits", { p_job_id: jobId, p_status: "failed", p_error_code: "video_submit_failed" });
    }
  }
  return readOwned(input.userId, jobId, variant.variant_key);
}

async function readOwned(userId: string, jobId: string, variantKey: string) {
  const { data, error } = await supabase().from("video_generation_jobs").select("*").eq("id", jobId).eq("user_id", userId).maybeSingle();
  if (error || !data) throw new ApiError({ status: 404, message: "Video job was not found.", code: "video_job_not_found" });
  return publicVideoJob(toJob(data as JobRow), variantKey);
}

export async function getCustomerVideo(userId: string, jobId: string) {
  const { data, error } = await supabase().from("video_generation_jobs").select("*").eq("id", jobId).eq("user_id", userId).maybeSingle();
  if (error || !data) throw new ApiError({ status: 404, message: "Video job was not found.", code: "video_job_not_found" });
  let job = toJob(data as JobRow);
  if (job.status === "submitted" || job.status === "processing") {
    await persistPolledJobs([job]);
    const fresh = await supabase().from("video_generation_jobs").select("*").eq("id", jobId).maybeSingle();
    if (fresh.data) job = toJob(fresh.data as JobRow);
  }
  const { data: variant } = await supabase().from("video_model_variants").select("variant_key").eq("id", job.variant_id).maybeSingle();
  return publicVideoJob(job, (variant?.variant_key as string | undefined) ?? job.model_id);
}

async function persistPolledJobs(jobs: VideoJob[]) {
  const upstream = client();
  await reconcileVideoBatch({
    jobs,
    now: new Date(),
    concurrency: 2,
    poll: (job) => upstream.poll(job.upstream_job_id ?? "", job.id),
    persist: async (job, ledger) => {
      await persistJobDecision(job, ledger);
    },
  });
}

async function persistJobDecision(job: VideoJob, ledger: VideoLedgerEntry[]) {
  if (job.status === "succeeded" && job.result_url) {
    await supabase().rpc("settle_video_credits", {
      p_job_id: job.id,
      p_charged: job.charged_points,
      p_result_url: job.result_url,
      p_result_expires_at: job.result_expires_at ?? new Date(Date.now() + VIDEO_RESULT_TTL_MS).toISOString(),
    });
    return;
  }
  if ((job.status === "failed" || job.status === "blocked" || job.status === "timed_out") && ledger.some((row) => row.type === "refund")) {
    await supabase().rpc("refund_video_credits", { p_job_id: job.id, p_status: job.status, p_error_code: job.error_code ?? "video_failed" });
    return;
  }
  await supabase().from("video_generation_jobs").update({
    status: job.status,
    progress: job.progress,
    provider_status: job.provider_status,
    error_code: job.error_code,
  }).eq("id", job.id);
}

export async function runVideoReconcileCycle(limit = 20) {
  const { data, error } = await supabase()
    .from("video_generation_jobs")
    .select("*")
    .in("status", ["submitted", "processing"])
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) return { scanned: 0, updated: 0, errors: 1 };
  const jobs = ((data ?? []) as JobRow[]).map(toJob);
  return reconcileVideoBatch({
    jobs,
    now: new Date(),
    concurrency: 2,
    poll: (job) => client().poll(job.upstream_job_id ?? "", job.id),
    persist: persistJobDecision,
  });
}

export async function listPublicVideoModels() {
  if (!videoGenerationEnabled() || !videoUpstreamConfigured()) return [];
  const { data: models, error } = await supabase().from("models").select("id, display_name, enabled, visible, model_type").eq("model_type", "video");
  if (error || !models) return [];
  const { data: variants } = await supabase().from("video_model_variants").select("model_id, enabled, sale_unit, sale_points_per_unit");
  const rows = (variants ?? []) as Array<{ model_id: string; enabled: boolean; sale_unit: string | null; sale_points_per_unit: number | null }>;
  return (models as Array<{ id: string; display_name: string | null; enabled: boolean; visible: boolean; model_type: string | null }>)
    .filter((model) => isSellableVideoModel({
      modelType: model.model_type,
      enabled: model.enabled,
      visible: model.visible,
      routeEnabled: true,
      upstreamConfigured: true,
      variants: rows.filter((row) => row.model_id === model.id),
    }))
    .map((model) => videoListItem(model));
}

let reconcilerStarted = false;

export function startVideoReconciler() {
  if (reconcilerStarted || process.env.TOKFAI_VIDEO_RECONCILE !== "1") return;
  reconcilerStarted = true;
  const parsed = Number(process.env.TOKFAI_VIDEO_RECONCILE_MS ?? 30_000);
  const delay = Number.isFinite(parsed) && parsed >= 5_000 ? parsed : 30_000;
  setInterval(() => {
    void runVideoReconcileCycle().catch(() => undefined);
  }, delay);
}

export function quoteVideoPoints(variant: Pick<VideoVariant, "sale_unit" | "sale_points_per_unit">, durationSeconds: number): number {
  return reservePoints(variant, durationSeconds);
}

export function successCharge(job: Pick<VideoJob, "sale_unit" | "sale_points_per_unit" | "requested_duration_seconds" | "reserved_points">, actualDuration: number | null): number {
  return chargedPointsForSuccess(job, actualDuration);
}

type AuditContext = {
  adminUser: { userId: string; email: string | null };
  ipAddress: string | null;
  userAgent: string | null;
  idempotencyKey: string;
};

export async function getAdminVideoDashboard() {
  const [{ data: variants }, { data: models }, { data: costs }, { data: jobs }] = await Promise.all([
    supabase().from("video_model_variants").select("*").order("model_id"),
    supabase().from("models").select("id, display_name, provider, model_type, enabled, visible").eq("model_type", "video"),
    supabase().from("model_cost_versions").select("model_id, video_unit, video_rmb_per_unit, effective_from").eq("cost_kind", "video"),
    supabase().from("video_generation_jobs").select("id, status, model_id, reserved_points, error_code, created_at").order("created_at", { ascending: false }).limit(200),
  ]);
  const modelRows = (models ?? []) as Array<{ id: string; display_name: string | null; provider: string | null; enabled: boolean; visible: boolean }>;
  const costRows = (costs ?? []) as Array<{ model_id: string; video_unit: string | null; video_rmb_per_unit: number | null; effective_from: string | null }>;
  const jobRows = (jobs ?? []) as Array<{ id: string; status: string; model_id: string | null; reserved_points: number | string | null; error_code: string | null; created_at: string }>;
  const terminal = jobRows.filter((job) => ["succeeded", "failed", "blocked", "timed_out", "refunded"].includes(job.status));
  const succeeded = terminal.filter((job) => job.status === "succeeded").length;
  const reasons = new Map<string, number>();
  for (const job of jobRows) {
    if (job.error_code) reasons.set(job.error_code, (reasons.get(job.error_code) ?? 0) + 1);
  }
  return {
    route_enabled: videoGenerationEnabled(),
    upstream_configured: videoUpstreamConfigured(),
    summary: {
      success_rate: terminal.length ? succeeded / terminal.length : null,
      processing: jobRows.filter((job) => job.status === "submitted" || job.status === "processing").length,
      manual_review: jobRows.filter((job) => job.status === "manual_review").length,
      failure_reasons: [...reasons.entries()].map(([code, count]) => ({ code, count })),
    },
    jobs: jobRows.filter((job) => job.status === "manual_review" || job.status === "processing" || job.status === "submitted").slice(0, 20).map((job) => ({
      id: job.id,
      status: job.status,
      model_id: job.model_id,
      reserved_points: num(job.reserved_points),
      error_code: job.error_code,
      created_at: job.created_at,
    })),
    models: modelRows,
    variants: ((variants ?? []) as VariantRow[]).map((variant) => {
      const cost = costRows
        .filter((row) => row.model_id === variant.model_id && row.video_unit === variant.sale_unit)
        .sort((a, b) => String(b.effective_from).localeCompare(String(a.effective_from)))[0];
      return {
        ...variant,
        sale_points_per_unit: num(variant.sale_points_per_unit),
        ...videoMargin(num(variant.sale_points_per_unit), cost?.video_rmb_per_unit ?? null, variant.sale_unit, cost?.video_unit ?? null),
      };
    }),
  };
}

async function audit(ctx: AuditContext, action: string, resourceId: string, request: Record<string, unknown>, result: Record<string, unknown>) {
  const written = await recordAdminAuditLog({
    actorUserId: ctx.adminUser.userId,
    actorEmail: ctx.adminUser.email,
    action,
    resourceType: "video_variant",
    resourceId,
    requestPayload: request,
    status: "succeeded",
    resultPayload: result,
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
    idempotencyKey: ctx.idempotencyKey || undefined,
  });
  if (!written.ok && !written.duplicate) {
    throw new ApiError({ status: 500, message: "Video change was not audited.", code: "audit_failed" });
  }
}

export async function createAdminVideoVariant(body: Record<string, unknown>, ctx: AuditContext) {
  const modelId = String(body.model_id ?? "").trim();
  const resolution = String(body.resolution ?? "").trim();
  const saleUnit = body.sale_unit === "per_second" || body.sale_unit === "per_request" ? body.sale_unit : null;
  const points = Number(body.sale_points_per_unit);
  if (!modelId || !["480p", "768p", "1080p"].includes(resolution) || !saleUnit || !(points > 0)) {
    throw new ApiError({ status: 400, message: "Video specification is incomplete.", code: "invalid_variant" });
  }
  const { data: model } = await supabase().from("models").select("model_type").eq("id", modelId).maybeSingle();
  if (model?.model_type !== "video") throw new ApiError({ status: 400, message: "Only video models can have video specifications.", code: "model_not_video" });
  const { data, error } = await supabase().from("video_model_variants").insert({
    model_id: modelId,
    variant_key: String(body.variant_key ?? resolution),
    provider: "grsai",
    resolution,
    min_duration_seconds: Number(body.min_duration_seconds ?? 1),
    max_duration_seconds: Number(body.max_duration_seconds ?? (resolution === "1080p" ? 10 : 15)),
    supports_text: body.supports_text !== false,
    supports_first_frame: body.supports_first_frame === true,
    supports_reference_image: body.supports_reference_image === true,
    supports_audio: body.supports_audio === true,
    sale_unit: saleUnit,
    sale_points_per_unit: Math.ceil(points),
    enabled: false,
  }).select("*").maybeSingle();
  if (error || !data) throw new ApiError({ status: 400, message: "Video specification was not saved.", code: "variant_write_failed" });
  await audit(ctx, "video_variant_create", (data as { id: string }).id, body, { id: (data as { id: string }).id });
  return data;
}

export async function updateAdminVideoVariant(id: string, body: Record<string, unknown>, ctx: AuditContext) {
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (body.sale_points_per_unit !== undefined) {
    const points = Number(body.sale_points_per_unit);
    if (!(points > 0)) throw new ApiError({ status: 400, message: "Sale price must be positive.", code: "missing_sale_price" });
    patch.sale_points_per_unit = Math.ceil(points);
  }
  if (body.enabled !== undefined) patch.enabled = body.enabled === true;
  if (body.sale_unit !== undefined) {
    if (body.sale_unit !== "per_second" && body.sale_unit !== "per_request") {
      throw new ApiError({ status: 400, message: "Sale unit must be per second or per request.", code: "mixed_sale_unit" });
    }
    patch.sale_unit = body.sale_unit;
  }
  const { data, error } = await supabase().from("video_model_variants").update(patch).eq("id", id).select("*").maybeSingle();
  if (error || !data) throw new ApiError({ status: 404, message: "Video specification was not found.", code: "variant_not_found" });
  await audit(ctx, "video_variant_update", id, body, { id });
  return data;
}

export async function adminResolveVideoJob(id: string, action: "refund" | "settle", body: Record<string, unknown>, ctx: AuditContext) {
  const { data } = await supabase().from("video_generation_jobs").select("*").eq("id", id).maybeSingle();
  if (!data) throw new ApiError({ status: 404, message: "Video job was not found.", code: "video_job_not_found" });
  const job = toJob(data as JobRow);
  if (job.status !== "manual_review") throw new ApiError({ status: 400, message: "Only manual review jobs can be resolved.", code: "not_manual_review" });
  if (action === "refund") {
    await supabase().rpc("refund_video_credits", { p_job_id: id, p_status: "failed", p_error_code: "manual_refund" });
  } else {
    const url = typeof body.result_url === "string" ? body.result_url.trim() : "";
    if (!url) throw new ApiError({ status: 400, message: "A result URL is required to settle.", code: "missing_result_url" });
    await supabase().rpc("settle_video_credits", {
      p_job_id: id,
      p_charged: job.reserved_points,
      p_result_url: url,
      p_result_expires_at: new Date(Date.now() + VIDEO_RESULT_TTL_MS).toISOString(),
    });
  }
  await audit(ctx, action === "refund" ? "video_manual_refund" : "video_manual_settle", id, body, { id, action });
  return { id, action };
}
