/**
 * Unit economics for GRSAI resale.
 * Chat retail is the stored RMB rate. Image retail divides fixed points by 10,000.
 * This module must not be called from chat or image debit paths.
 */

export const IMAGE_POINTS_PER_RMB = 10_000;
export const MARGIN_PROVIDER = "grsai" as const;

export type CostKind = "chat" | "image" | "video";
export type CostSource = "manual" | "invoice" | "provider_statement";
export type VideoUnit = "per_second" | "per_request";
export type QuoteFamily = "chat" | "image" | "video" | "unclassified";
export type MarginUnit =
  | "rmb_per_million_tokens"
  | "rmb_per_generation"
  | "rmb_per_second"
  | "rmb_per_request"
  | "unspecified";

export type PurchaseDraft = {
  provider: typeof MARGIN_PROVIDER;
  paid_rmb: number;
  upstream_credits: number;
  payment_fee_rmb: number;
  fx_loss_rmb: number;
  purchased_at: string;
  note: string | null;
  voucher_ref: string | null;
};

export type PurchaseBatch = PurchaseDraft & {
  id: string;
  total_cost_rmb: number;
  unit_credit_cost_rmb: number;
  created_by: string;
  created_at: string;
  idempotency_key: string;
};

export type CostDraft = {
  model_id: string;
  cost_kind: CostKind;
  input_rmb_per_million: number | null;
  output_rmb_per_million: number | null;
  cached_rmb_per_million: number | null;
  image_rmb_per_generation: number | null;
  video_unit: VideoUnit | null;
  video_rmb_per_unit: number | null;
  /** Set only for a video resolution. Chat and image drafts leave this empty. */
  variant_key?: string | null;
  effective_from: string;
  source: CostSource;
};

export type CostVersion = CostDraft & {
  id: string;
  created_by: string;
  created_at: string;
  idempotency_key: string;
};

export type RetailRow = {
  model_id: string;
  display_name: string | null;
  model_type: string | null;
  input_credits_per_million_tokens: number | null;
  output_credits_per_million_tokens: number | null;
  image_credits_per_generation: number | null;
  /** Same unit as billing: RMB per 1,000,000 tokens. Column may be absent. */
  cached_input_rmb_per_million_tokens?: number | null;
  /** Set only when model_pricing has an explicit video sale price and unit. */
  video_sale_rmb?: number | null;
  video_sale_unit?: VideoUnit | null;
};

export type MarginComponent = {
  key: "input" | "output" | "cached" | "image" | "video";
  unit: MarginUnit;
  retail_rmb: number | null;
  cost_rmb: number | null;
  margin_rmb: number | null;
  margin_rate: number | null;
  cost_pending: boolean;
  price_missing: boolean;
  zero_price: boolean;
  negative: boolean;
  unit_mismatch: boolean;
};

export type ModelQuote = {
  model_id: string;
  display_name: string | null;
  model_type: string | null;
  family: QuoteFamily;
  unclassified: boolean;
  cost_effective_from: string | null;
  cost_source: CostSource | null;
  components: MarginComponent[];
};

export type MarginSummary = {
  provider: typeof MARGIN_PROVIDER;
  cumulative_purchase_rmb: number;
  weighted_unit_cost_rmb: number | null;
  models_with_cost: number;
  models_cost_pending: number;
  negative_margin_models: number;
  economics_scope: "unit";
  revenue_rmb: null;
};

export type MarginDashboard = {
  summary: MarginSummary;
  purchases: PurchaseBatch[];
  quotes: ModelQuote[];
};

export type MarginActor = {
  userId: string;
  email: string | null;
};

export type MarginAuditEvent = {
  action: "margin.purchase.create" | "margin.cost.create";
  resourceType: "upstream_purchase_batch" | "model_cost_version";
  resourceId: string;
  requestPayload: Record<string, unknown>;
  resultPayload: Record<string, unknown>;
};

export type MarginRepo = {
  findPurchase(actorId: string, idempotencyKey: string): Promise<PurchaseBatch | null>;
  insertPurchase(batch: PurchaseBatch): Promise<PurchaseBatch>;
  listPurchases(): Promise<PurchaseBatch[]>;
  findCost(actorId: string, idempotencyKey: string): Promise<CostVersion | null>;
  insertCost(row: CostVersion): Promise<CostVersion>;
  listCosts(): Promise<CostVersion[]>;
  listRetail(): Promise<RetailRow[]>;
  getModelType(modelId: string): Promise<string | null | undefined>;
};

export type MarginAuditSink = {
  record(event: MarginAuditEvent, actor: MarginActor): Promise<{ ok: boolean }>;
};

const COST_KINDS = new Set<CostKind>(["chat", "image", "video"]);
const COST_SOURCES = new Set<CostSource>(["manual", "invoice", "provider_statement"]);
const VIDEO_UNITS = new Set<VideoUnit>(["per_second", "per_request"]);

export function roundRmb(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("invalid_rmb");
  }
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function purchaseTotalCostRmb(input: {
  paid_rmb: number;
  payment_fee_rmb: number;
  fx_loss_rmb: number;
}): number {
  return roundRmb(input.paid_rmb + input.payment_fee_rmb + input.fx_loss_rmb);
}

export function unitCreditCostRmb(totalCostRmb: number, upstreamCredits: number): number {
  if (!(upstreamCredits > 0)) {
    throw new Error("invalid_upstream_credits");
  }
  return roundRmb(totalCostRmb / upstreamCredits);
}

export function weightedAverageUnitCost(
  batches: Array<{ total_cost_rmb: number; upstream_credits: number }>
): number | null {
  let cost = 0;
  let credits = 0;
  for (const batch of batches) {
    cost += batch.total_cost_rmb;
    credits += batch.upstream_credits;
  }
  if (!(credits > 0)) return null;
  return roundRmb(cost / credits);
}

/** Chat rates are already RMB per 1,000,000 tokens. Do not rescale by magnitude. */
export function chatRetailRmbPerMillion(stored: number | null | undefined): number | null {
  if (stored == null) return null;
  if (!Number.isFinite(stored) || stored < 0) return null;
  return roundRmb(stored);
}

/** Image column is fixed compute points per generation. */
export function imageRetailRmbPerGeneration(points: number | null | undefined): number | null {
  if (points == null) return null;
  if (!Number.isFinite(points) || points < 0) return null;
  return roundRmb(points / IMAGE_POINTS_PER_RMB);
}

export function componentMargin(input: {
  key: MarginComponent["key"];
  unit: MarginUnit;
  retailUnit: MarginUnit;
  costUnit: MarginUnit;
  retailRmb: number | null;
  costRmb: number | null;
}): MarginComponent {
  const base = {
    key: input.key,
    unit: input.unit,
    retail_rmb: input.retailRmb,
    cost_rmb: input.costRmb,
    margin_rmb: null as number | null,
    margin_rate: null as number | null,
    cost_pending: input.costRmb == null,
    price_missing: input.retailRmb == null,
    zero_price: input.retailRmb === 0,
    negative: false,
    unit_mismatch: false,
  };
  if (input.retailUnit !== input.costUnit) {
    return { ...base, unit_mismatch: true, margin_rmb: null, margin_rate: null };
  }
  if (input.retailRmb == null || input.costRmb == null) return base;
  const margin = roundRmb(input.retailRmb - input.costRmb);
  return {
    ...base,
    margin_rmb: margin,
    margin_rate: input.retailRmb === 0 ? null : roundRmb(margin / input.retailRmb),
    negative: margin < 0,
    zero_price: input.retailRmb === 0,
  };
}

export function quoteFamily(modelType: string | null | undefined): QuoteFamily {
  if (modelType === "chat" || modelType === "image" || modelType === "video") {
    return modelType;
  }
  return "unclassified";
}

export function selectEffectiveCost(
  versions: CostVersion[],
  modelId: string,
  asOf: Date
): CostVersion | null {
  const eligible = versions.filter((row) => {
    if (row.model_id !== modelId) return false;
    const from = Date.parse(row.effective_from);
    return Number.isFinite(from) && from <= asOf.getTime();
  });
  eligible.sort((a, b) => {
    const from = Date.parse(b.effective_from) - Date.parse(a.effective_from);
    if (from !== 0) return from;
    const created = Date.parse(b.created_at) - Date.parse(a.created_at);
    if (created !== 0) return created;
    return b.id.localeCompare(a.id);
  });
  return eligible[0] ?? null;
}

function chatComponent(
  key: "input" | "output" | "cached",
  retail: number | null,
  cost: number | null
): MarginComponent {
  return componentMargin({
    key,
    unit: "rmb_per_million_tokens",
    retailUnit: "rmb_per_million_tokens",
    costUnit: "rmb_per_million_tokens",
    retailRmb: retail,
    costRmb: cost,
  });
}

export function quoteModel(retail: RetailRow, cost: CostVersion | null): ModelQuote {
  const family = quoteFamily(retail.model_type);
  const header = {
    model_id: retail.model_id,
    display_name: retail.display_name,
    model_type: retail.model_type,
    family,
    unclassified: family === "unclassified",
    cost_effective_from: family === "unclassified" ? null : (cost?.effective_from ?? null),
    cost_source: family === "unclassified" ? null : (cost?.source ?? null),
  };
  if (family === "unclassified") {
    return { ...header, components: [] };
  }
  if (family === "image") {
    return {
      ...header,
      components: [
        componentMargin({
          key: "image",
          unit: "rmb_per_generation",
          retailUnit: "rmb_per_generation",
          costUnit: "rmb_per_generation",
          retailRmb: imageRetailRmbPerGeneration(retail.image_credits_per_generation),
          costRmb: cost?.cost_kind === "image" ? cost.image_rmb_per_generation : null,
        }),
      ],
    };
  }
  if (family === "video") {
    return { ...header, components: [videoComponent(retail, cost)] };
  }
  const chatCost = cost?.cost_kind === "chat" ? cost : null;
  return {
    ...header,
    components: [
      chatComponent(
        "input",
        chatRetailRmbPerMillion(retail.input_credits_per_million_tokens),
        chatCost?.input_rmb_per_million ?? null
      ),
      chatComponent(
        "output",
        chatRetailRmbPerMillion(retail.output_credits_per_million_tokens),
        chatCost?.output_rmb_per_million ?? null
      ),
      chatComponent(
        "cached",
        chatRetailRmbPerMillion(retail.cached_input_rmb_per_million_tokens),
        chatCost?.cached_rmb_per_million ?? null
      ),
    ],
  };
}

function videoMarginUnit(unit: VideoUnit): MarginUnit {
  return unit === "per_second" ? "rmb_per_second" : "rmb_per_request";
}

function explicitVideoSale(retail: RetailRow): { unit: VideoUnit; rmb: number } | null {
  const unit = retail.video_sale_unit;
  if (unit !== "per_second" && unit !== "per_request") return null;
  const rmb = chatRetailRmbPerMillion(retail.video_sale_rmb);
  if (rmb == null) return null;
  return { unit, rmb };
}

function videoComponent(retail: RetailRow, cost: CostVersion | null): MarginComponent {
  const sale = explicitVideoSale(retail);
  const costUnit = cost?.cost_kind === "video" ? cost.video_unit : null;
  const costRmb = cost?.cost_kind === "video" ? cost.video_rmb_per_unit : null;
  if (!sale) {
    const unit = costUnit ? videoMarginUnit(costUnit) : "unspecified";
    return {
      key: "video",
      unit,
      retail_rmb: null,
      cost_rmb: costRmb,
      margin_rmb: null,
      margin_rate: null,
      cost_pending: costRmb == null,
      price_missing: true,
      zero_price: false,
      negative: false,
      unit_mismatch: false,
    };
  }
  return componentMargin({
    key: "video",
    unit: videoMarginUnit(sale.unit),
    retailUnit: videoMarginUnit(sale.unit),
    costUnit: costUnit ? videoMarginUnit(costUnit) : videoMarginUnit(sale.unit),
    retailRmb: sale.rmb,
    costRmb,
  });
}

export function filterQuotes(
  quotes: ModelQuote[],
  family: "all" | QuoteFamily
): ModelQuote[] {
  if (family === "all") return quotes;
  return quotes.filter((row) => row.family === family);
}

export function summarizeMargin(
  purchases: PurchaseBatch[],
  quotes: ModelQuote[]
): MarginSummary {
  return {
    provider: MARGIN_PROVIDER,
    cumulative_purchase_rmb: roundRmb(
      purchases.reduce((sum, row) => sum + row.total_cost_rmb, 0)
    ),
    weighted_unit_cost_rmb: weightedAverageUnitCost(purchases),
    models_with_cost: quotes.filter((row) => row.cost_effective_from != null).length,
    models_cost_pending: quotes.filter((row) => row.cost_effective_from == null).length,
    negative_margin_models: quotes.filter((row) =>
      row.components.some((component) => component.negative)
    ).length,
    economics_scope: "unit",
    revenue_rmb: null,
  };
}

export function buildMarginDashboard(
  purchases: PurchaseBatch[],
  retail: RetailRow[],
  costs: CostVersion[],
  asOf: Date
): MarginDashboard {
  const quotes = retail.map((row) =>
    quoteModel(row, selectEffectiveCost(costs, row.model_id, asOf))
  );
  const ordered = [...purchases].sort(
    (a, b) => Date.parse(b.purchased_at) - Date.parse(a.purchased_at)
  );
  return {
    summary: summarizeMargin(ordered, quotes),
    purchases: ordered,
    quotes,
  };
}

function readMoney(value: unknown, field: string): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { ok: false, error: `invalid_${field}` };
  }
  if (value < 0 || value > 1_000_000_000_000) {
    return { ok: false, error: `invalid_${field}` };
  }
  return { ok: true, value: roundRmb(value) };
}

function readOptionalMoney(
  value: unknown,
  field: string
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (value == null || value === "") return { ok: true, value: null };
  const read = readMoney(value, field);
  if (!read.ok) return read;
  return { ok: true, value: read.value };
}

function readTimestamp(value: unknown, field: string): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof value !== "string" || !value.trim()) return { ok: false, error: `invalid_${field}` };
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return { ok: false, error: `invalid_${field}` };
  return { ok: true, value: new Date(parsed).toISOString() };
}

export function validatePurchase(
  input: Record<string, unknown>
): { ok: true; draft: PurchaseDraft } | { ok: false; error: string } {
  const provider = input.provider == null || input.provider === "" ? MARGIN_PROVIDER : input.provider;
  if (provider !== MARGIN_PROVIDER) return { ok: false, error: "invalid_provider" };
  const paid = readMoney(input.paid_rmb, "paid_rmb");
  if (!paid.ok) return paid;
  const fee = readMoney(input.payment_fee_rmb ?? 0, "payment_fee_rmb");
  if (!fee.ok) return fee;
  const fx = readMoney(input.fx_loss_rmb ?? 0, "fx_loss_rmb");
  if (!fx.ok) return fx;
  const credits = readMoney(input.upstream_credits, "upstream_credits");
  if (!credits.ok || !(credits.value > 0)) return { ok: false, error: "invalid_upstream_credits" };
  const purchased = readTimestamp(input.purchased_at, "purchased_at");
  if (!purchased.ok) return purchased;
  const note = readShortText(input.note, 500, true);
  if (!note.ok) return { ok: false, error: "invalid_note" };
  const voucher = readShortText(input.voucher_ref, 80, true);
  if (!voucher.ok) return { ok: false, error: "invalid_voucher_ref" };
  if (voucher.value && /[\r\n]/.test(voucher.value)) {
    return { ok: false, error: "invalid_voucher_ref" };
  }
  return {
    ok: true,
    draft: {
      provider: MARGIN_PROVIDER,
      paid_rmb: paid.value,
      payment_fee_rmb: fee.value,
      fx_loss_rmb: fx.value,
      upstream_credits: credits.value,
      purchased_at: purchased.value,
      note: note.value,
      voucher_ref: voucher.value,
    },
  };
}

function readShortText(
  value: unknown,
  max: number,
  optional: boolean
): { ok: true; value: string | null } | { ok: false } {
  if (value == null || value === "") return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!optional && !trimmed) return { ok: false };
  if (trimmed.length > max) return { ok: false };
  return { ok: true, value: trimmed };
}

export function costKindForModel(
  modelType: string | null | undefined,
  costKind: CostKind
): "ok" | "model_type_unclassified" | "model_type_mismatch" {
  const family = quoteFamily(modelType);
  if (family === "unclassified") return "model_type_unclassified";
  if (family !== costKind) return "model_type_mismatch";
  return "ok";
}

export function validateCost(
  input: Record<string, unknown>,
  modelType: string | null | undefined
): { ok: true; draft: CostDraft } | { ok: false; error: string } {
  const modelId = typeof input.model_id === "string" ? input.model_id.trim() : "";
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(modelId)) {
    return { ok: false, error: "invalid_model_id" };
  }
  const kind = input.cost_kind;
  if (typeof kind !== "string" || !COST_KINDS.has(kind as CostKind)) {
    return { ok: false, error: "invalid_cost_kind" };
  }
  const match = costKindForModel(modelType, kind as CostKind);
  if (match !== "ok") return { ok: false, error: match };
  const source = input.source ?? "manual";
  if (typeof source !== "string" || !COST_SOURCES.has(source as CostSource)) {
    return { ok: false, error: "invalid_source" };
  }
  const effective = readTimestamp(input.effective_from, "effective_from");
  if (!effective.ok) return effective;
  const inputRmb = readOptionalMoney(input.input_rmb_per_million, "input_rmb_per_million");
  const outputRmb = readOptionalMoney(input.output_rmb_per_million, "output_rmb_per_million");
  const cachedRmb = readOptionalMoney(input.cached_rmb_per_million, "cached_rmb_per_million");
  const imageRmb = readOptionalMoney(input.image_rmb_per_generation, "image_rmb_per_generation");
  const videoRmb = readOptionalMoney(input.video_rmb_per_unit, "video_rmb_per_unit");
  if (!inputRmb.ok) return inputRmb;
  if (!outputRmb.ok) return outputRmb;
  if (!cachedRmb.ok) return cachedRmb;
  if (!imageRmb.ok) return imageRmb;
  if (!videoRmb.ok) return videoRmb;
  const videoUnit = input.video_unit == null || input.video_unit === "" ? null : input.video_unit;
  if (videoUnit != null && (typeof videoUnit !== "string" || !VIDEO_UNITS.has(videoUnit as VideoUnit))) {
    return { ok: false, error: "invalid_video_unit" };
  }

  if (kind === "chat") {
    if (inputRmb.value == null && outputRmb.value == null && cachedRmb.value == null) {
      return { ok: false, error: "missing_chat_cost" };
    }
    return {
      ok: true,
      draft: {
        model_id: modelId,
        cost_kind: "chat",
        input_rmb_per_million: inputRmb.value,
        output_rmb_per_million: outputRmb.value,
        cached_rmb_per_million: cachedRmb.value,
        image_rmb_per_generation: null,
        video_unit: null,
        video_rmb_per_unit: null,
        variant_key: null,
        effective_from: effective.value,
        source: source as CostSource,
      },
    };
  }
  if (kind === "image") {
    if (imageRmb.value == null) return { ok: false, error: "missing_image_cost" };
    return {
      ok: true,
      draft: {
        model_id: modelId,
        cost_kind: "image",
        input_rmb_per_million: null,
        output_rmb_per_million: null,
        cached_rmb_per_million: null,
        image_rmb_per_generation: imageRmb.value,
        video_unit: null,
        video_rmb_per_unit: null,
        variant_key: null,
        effective_from: effective.value,
        source: source as CostSource,
      },
    };
  }
  if (videoUnit == null || videoRmb.value == null) {
    return { ok: false, error: "missing_video_cost" };
  }
  const variantKey = readVideoVariantKey(input.variant_key);
  if (!variantKey.ok) return variantKey;
  if (variantKey.value == null) return { ok: false, error: "missing_variant_key" };
  return {
    ok: true,
    draft: {
      model_id: modelId,
      cost_kind: "video",
      input_rmb_per_million: null,
      output_rmb_per_million: null,
      cached_rmb_per_million: null,
      image_rmb_per_generation: null,
      video_unit: videoUnit as VideoUnit,
      video_rmb_per_unit: videoRmb.value,
      variant_key: variantKey.value,
      effective_from: effective.value,
      source: source as CostSource,
    },
  };
}

function readVideoVariantKey(raw: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw == null || raw === "") return { ok: true, value: null };
  if (typeof raw !== "string") return { ok: false, error: "invalid_variant_key" };
  const key = raw.trim();
  if (key === "480p" || key === "768p" || key === "1080p") return { ok: true, value: key };
  return { ok: false, error: "invalid_variant_key" };
}

function requireActor(actor: MarginActor | null): { ok: true } | { ok: false; error: "admin_required" } {
  if (!actor?.userId?.trim()) return { ok: false, error: "admin_required" };
  return { ok: true };
}

function requireKey(idempotencyKey: string): { ok: true; key: string } | { ok: false; error: "missing_idempotency_key" } {
  const key = idempotencyKey.trim();
  if (!key || key.length > 128) return { ok: false, error: "missing_idempotency_key" };
  return { ok: true, key };
}

export function purchaseAuditEvent(batch: PurchaseBatch): MarginAuditEvent {
  return {
    action: "margin.purchase.create",
    resourceType: "upstream_purchase_batch",
    resourceId: batch.id,
    requestPayload: {
      provider: batch.provider,
      paid_rmb: batch.paid_rmb,
      upstream_credits: batch.upstream_credits,
      payment_fee_rmb: batch.payment_fee_rmb,
      fx_loss_rmb: batch.fx_loss_rmb,
      purchased_at: batch.purchased_at,
      voucher_ref: batch.voucher_ref,
    },
    resultPayload: {
      total_cost_rmb: batch.total_cost_rmb,
      unit_credit_cost_rmb: batch.unit_credit_cost_rmb,
    },
  };
}

export function costAuditEvent(row: CostVersion): MarginAuditEvent {
  return {
    action: "margin.cost.create",
    resourceType: "model_cost_version",
    resourceId: row.id,
    requestPayload: {
      model_id: row.model_id,
      cost_kind: row.cost_kind,
      effective_from: row.effective_from,
      source: row.source,
    },
    resultPayload: {
      input_rmb_per_million: row.input_rmb_per_million,
      output_rmb_per_million: row.output_rmb_per_million,
      cached_rmb_per_million: row.cached_rmb_per_million,
      image_rmb_per_generation: row.image_rmb_per_generation,
      video_unit: row.video_unit,
      video_rmb_per_unit: row.video_rmb_per_unit,
    },
  };
}

export async function savePurchase(args: {
  input: Record<string, unknown>;
  actor: MarginActor | null;
  idempotencyKey: string;
  id: string;
  now: string;
  repo: MarginRepo;
  audit: MarginAuditSink;
}): Promise<
  | { ok: true; batch: PurchaseBatch; replayed: boolean }
  | { ok: false; error: string }
> {
  const actor = requireActor(args.actor);
  if (!actor.ok) return actor;
  const key = requireKey(args.idempotencyKey);
  if (!key.ok) return key;
  const validated = validatePurchase(args.input);
  if (!validated.ok) return validated;
  const existing = await args.repo.findPurchase(args.actor!.userId, key.key);
  if (existing) return { ok: true, batch: existing, replayed: true };
  const total = purchaseTotalCostRmb(validated.draft);
  const batch: PurchaseBatch = {
    ...validated.draft,
    id: args.id,
    total_cost_rmb: total,
    unit_credit_cost_rmb: unitCreditCostRmb(total, validated.draft.upstream_credits),
    created_by: args.actor!.userId,
    created_at: args.now,
    idempotency_key: key.key,
  };
  const stored = await args.repo.insertPurchase(batch);
  const written = await args.audit.record(purchaseAuditEvent(stored), args.actor!);
  if (!written.ok) return { ok: false, error: "audit_failed" };
  return { ok: true, batch: stored, replayed: false };
}

export async function saveCostVersion(args: {
  input: Record<string, unknown>;
  actor: MarginActor | null;
  idempotencyKey: string;
  id: string;
  now: string;
  repo: MarginRepo;
  audit: MarginAuditSink;
}): Promise<
  | { ok: true; cost: CostVersion; replayed: boolean }
  | { ok: false; error: string }
> {
  const actor = requireActor(args.actor);
  if (!actor.ok) return actor;
  const key = requireKey(args.idempotencyKey);
  if (!key.ok) return key;
  const modelId = typeof args.input.model_id === "string" ? args.input.model_id.trim() : "";
  const modelType = modelId ? await args.repo.getModelType(modelId) : undefined;
  if (modelType === undefined) return { ok: false, error: "model_not_found" };
  const validated = validateCost(args.input, modelType);
  if (!validated.ok) return validated;
  const existing = await args.repo.findCost(args.actor!.userId, key.key);
  if (existing) return { ok: true, cost: existing, replayed: true };
  const row: CostVersion = {
    ...validated.draft,
    id: args.id,
    created_by: args.actor!.userId,
    created_at: args.now,
    idempotency_key: key.key,
  };
  const stored = await args.repo.insertCost(row);
  const written = await args.audit.record(costAuditEvent(stored), args.actor!);
  if (!written.ok) return { ok: false, error: "audit_failed" };
  return { ok: true, cost: stored, replayed: false };
}
