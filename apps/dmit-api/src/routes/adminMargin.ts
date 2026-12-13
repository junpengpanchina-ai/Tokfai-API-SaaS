import { randomUUID } from "node:crypto";

import {
  buildMarginDashboard,
  saveCostVersion,
  savePurchase,
  type CostVersion,
  type MarginActor,
  type MarginAuditEvent,
  type MarginDashboard,
  type MarginRepo,
  type PurchaseBatch,
  type RetailRow,
} from "../margin/upstreamMargin.js";
import { recordAdminAuditLog } from "../lib/adminAuditLog.js";
import type { AdminUserContext } from "../middleware/requireAdminV1.js";
import { supabase } from "../supabase.js";

export type MarginWriteContext = {
  adminUser: AdminUserContext;
  ipAddress: string | null;
  userAgent: string | null;
  idempotencyKey: string;
};

function num(value: unknown): number | null {
  if (value == null || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function mapPurchase(row: Record<string, unknown>): PurchaseBatch {
  const paid = num(row.paid_rmb) ?? 0;
  const fee = num(row.payment_fee_rmb) ?? 0;
  const fx = num(row.fx_loss_rmb) ?? 0;
  const credits = num(row.upstream_credits) ?? 0;
  const total = num(row.total_cost_rmb) ?? paid + fee + fx;
  return {
    id: String(row.id),
    provider: "grsai",
    paid_rmb: paid,
    upstream_credits: credits,
    payment_fee_rmb: fee,
    fx_loss_rmb: fx,
    total_cost_rmb: total,
    unit_credit_cost_rmb: num(row.unit_credit_cost_rmb) ?? (credits > 0 ? total / credits : 0),
    purchased_at: String(row.purchased_at),
    note: typeof row.note === "string" ? row.note : null,
    voucher_ref: typeof row.voucher_ref === "string" ? row.voucher_ref : null,
    created_by: String(row.created_by),
    created_at: String(row.created_at),
    idempotency_key: String(row.idempotency_key ?? ""),
  };
}

function mapCost(row: Record<string, unknown>): CostVersion {
  return {
    id: String(row.id),
    model_id: String(row.model_id),
    cost_kind: row.cost_kind as CostVersion["cost_kind"],
    input_rmb_per_million: num(row.input_rmb_per_million),
    output_rmb_per_million: num(row.output_rmb_per_million),
    cached_rmb_per_million: num(row.cached_rmb_per_million),
    image_rmb_per_generation: num(row.image_rmb_per_generation),
    video_unit: (row.video_unit as CostVersion["video_unit"]) ?? null,
    video_rmb_per_unit: num(row.video_rmb_per_unit),
    variant_key: typeof row.variant_key === "string" && row.variant_key ? row.variant_key : null,
    effective_from: String(row.effective_from),
    source: row.source as CostVersion["source"],
    created_by: String(row.created_by),
    created_at: String(row.created_at),
    idempotency_key: String(row.idempotency_key ?? ""),
  };
}

function dbRepo(): MarginRepo {
  return {
    async findPurchase(actorId, idempotencyKey) {
      const { data, error } = await supabase()
        .from("upstream_purchase_batches")
        .select("*")
        .eq("created_by", actorId)
        .eq("idempotency_key", idempotencyKey)
        .maybeSingle();
      if (error) throw new Error("margin_read_failed");
      return data ? mapPurchase(data as Record<string, unknown>) : null;
    },
    async insertPurchase(batch) {
      const { data, error } = await supabase()
        .from("upstream_purchase_batches")
        .insert({
          id: batch.id,
          provider: batch.provider,
          paid_rmb: batch.paid_rmb,
          upstream_credits: batch.upstream_credits,
          payment_fee_rmb: batch.payment_fee_rmb,
          fx_loss_rmb: batch.fx_loss_rmb,
          purchased_at: batch.purchased_at,
          note: batch.note,
          voucher_ref: batch.voucher_ref,
          created_by: batch.created_by,
          created_at: batch.created_at,
          idempotency_key: batch.idempotency_key,
        })
        .select("*")
        .single();
      if (error || !data) throw new Error("margin_write_failed");
      return mapPurchase({
        ...(data as Record<string, unknown>),
        total_cost_rmb: batch.total_cost_rmb,
        unit_credit_cost_rmb: batch.unit_credit_cost_rmb,
      });
    },
    async listPurchases() {
      const { data, error } = await supabase()
        .from("upstream_purchase_batches")
        .select("*")
        .eq("provider", "grsai")
        .order("purchased_at", { ascending: false });
      if (error) throw new Error("margin_read_failed");
      return (data ?? []).map((row) => mapPurchase(row as Record<string, unknown>));
    },
    async findCost(actorId, idempotencyKey) {
      const { data, error } = await supabase()
        .from("model_cost_versions")
        .select("*")
        .eq("created_by", actorId)
        .eq("idempotency_key", idempotencyKey)
        .maybeSingle();
      if (error) throw new Error("margin_read_failed");
      return data ? mapCost(data as Record<string, unknown>) : null;
    },
    async insertCost(row) {
      const { data, error } = await supabase()
        .from("model_cost_versions")
        .insert({
          id: row.id,
          model_id: row.model_id,
          cost_kind: row.cost_kind,
          input_rmb_per_million: row.input_rmb_per_million,
          output_rmb_per_million: row.output_rmb_per_million,
          cached_rmb_per_million: row.cached_rmb_per_million,
          image_rmb_per_generation: row.image_rmb_per_generation,
          video_unit: row.video_unit,
          video_rmb_per_unit: row.video_rmb_per_unit,
          ...(row.variant_key ? { variant_key: row.variant_key } : {}),
          effective_from: row.effective_from,
          source: row.source,
          created_by: row.created_by,
          created_at: row.created_at,
          idempotency_key: row.idempotency_key,
        })
        .select("*")
        .single();
      if (error || !data) throw new Error("margin_write_failed");
      return mapCost(data as Record<string, unknown>);
    },
    async listCosts() {
      const { data, error } = await supabase()
        .from("model_cost_versions")
        .select("*")
        .order("effective_from", { ascending: false });
      if (error) throw new Error("margin_read_failed");
      return (data ?? []).map((row) => mapCost(row as Record<string, unknown>));
    },
    async listRetail() {
      const columns =
        "id, display_name, model_type, model_pricing(input_credits_per_million_tokens, output_credits_per_million_tokens, image_credits_per_generation, cached_input_rmb_per_million_tokens)";
      const withCached = await supabase().from("models").select(columns).order("id", { ascending: true });
      const missingCached =
        withCached.error != null &&
        /cached_input_rmb_per_million_tokens/i.test(withCached.error.message ?? "");
      const loaded = missingCached
        ? await supabase()
            .from("models")
            .select(
              "id, display_name, model_type, model_pricing(input_credits_per_million_tokens, output_credits_per_million_tokens, image_credits_per_generation)"
            )
            .order("id", { ascending: true })
        : withCached;
      if (loaded.error) throw new Error("margin_read_failed");
      return (loaded.data ?? []).map((row) => {
        const record = row as Record<string, unknown>;
        const pricing = Array.isArray(record.model_pricing)
          ? (record.model_pricing[0] as Record<string, unknown> | undefined)
          : (record.model_pricing as Record<string, unknown> | null);
        const retail: RetailRow = {
          model_id: String(record.id),
          display_name: typeof record.display_name === "string" ? record.display_name : null,
          model_type: typeof record.model_type === "string" ? record.model_type : null,
          input_credits_per_million_tokens: num(pricing?.input_credits_per_million_tokens),
          output_credits_per_million_tokens: num(pricing?.output_credits_per_million_tokens),
          image_credits_per_generation: num(pricing?.image_credits_per_generation),
          cached_input_rmb_per_million_tokens: num(pricing?.cached_input_rmb_per_million_tokens),
          video_sale_rmb: null,
          video_sale_unit: null,
        };
        return retail;
      });
    },
    async getModelType(modelId) {
      const { data, error } = await supabase()
        .from("models")
        .select("model_type")
        .eq("id", modelId)
        .maybeSingle();
      if (error) throw new Error("margin_read_failed");
      if (!data) return undefined;
      return typeof data.model_type === "string" ? data.model_type : null;
    },
  };
}

function auditSink(ctx: MarginWriteContext) {
  return {
    async record(event: MarginAuditEvent, actor: MarginActor) {
      const written = await recordAdminAuditLog({
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: event.action,
        resourceType: event.resourceType,
        resourceId: event.resourceId,
        requestPayload: event.requestPayload,
        resultPayload: event.resultPayload,
        status: "succeeded",
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent,
        idempotencyKey: ctx.idempotencyKey,
      });
      return { ok: written.ok };
    },
  };
}

function actorOf(ctx: MarginWriteContext): MarginActor {
  return { userId: ctx.adminUser.userId, email: ctx.adminUser.email };
}

export async function getAdminMarginDashboard(asOf = new Date()): Promise<MarginDashboard> {
  const repo = dbRepo();
  const [purchases, costs, retail] = await Promise.all([
    repo.listPurchases(),
    repo.listCosts(),
    repo.listRetail(),
  ]);
  return buildMarginDashboard(purchases, retail, costs, asOf);
}

export async function createAdminMarginPurchase(
  input: Record<string, unknown>,
  ctx: MarginWriteContext
) {
  return savePurchase({
    input,
    actor: actorOf(ctx),
    idempotencyKey: ctx.idempotencyKey,
    id: randomUUID(),
    now: new Date().toISOString(),
    repo: dbRepo(),
    audit: auditSink(ctx),
  });
}

export async function createAdminMarginCost(
  input: Record<string, unknown>,
  ctx: MarginWriteContext
) {
  return saveCostVersion({
    input,
    actor: actorOf(ctx),
    idempotencyKey: ctx.idempotencyKey,
    id: randomUUID(),
    now: new Date().toISOString(),
    repo: dbRepo(),
    audit: auditSink(ctx),
  });
}
