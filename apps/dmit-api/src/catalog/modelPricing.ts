import { isModelCallable } from "./modelCatalogRecovery.js";
import { log } from "../logger.js";
import { supabase } from "../supabase.js";
import { getModelConfig } from "../upstream/modelCatalog.js";
import {
  listAliasModelsForCatalog,
  resolveChatModel,
} from "../upstream/modelAliases.js";
import { isUnavailableImageModel } from "../upstream/imageModelAliases.js";
import { priceFor } from "../upstream/pricing.js";
import { ApiError } from "../errors.js";
import {
  imageFixedChargePoints,
  isVideoBlockedFromSettlement,
  quoteChatComputePoints,
  rmbToComputePoints,
  chatUsageRmb,
  VIDEO_BILLING_NOT_AVAILABLE_CODE,
} from "../lib/computePoints.js";
import { tokfaiClientDisplayName } from "./clientModelDisplayName.js";
import { resolveModelCapabilityFlags } from "../lib/toolCallCapability.js";
import {
  filterPublicModelsList,
  isDeniedPublicModelId,
} from "./publicModelsListFilter.js";
import {
  DEFAULT_IMAGE_MODEL_ID,
  isHiddenInternalModel,
  isKnownChatModelKind,
  isSlowExperimentalChatModel,
  listStaticSuggestedChatModelIds,
  listStaticSuggestedImageModelIds,
  STATIC_IMAGE_MODEL_IDS,
} from "./modelRegistry.js";

export type ModelBillingType = "chat" | "image" | "video";

/** Active retail pricing row from public.model_pricing (P7.10 shape). */
export type ModelPricingConfig = {
  modelId: string;
  billingType: ModelBillingType;
  /** RMB per 1,000,000 input tokens. Column name is historical. */
  inputCreditsPerMillionTokens: number;
  /** RMB per 1,000,000 output tokens. Column name is historical. */
  outputCreditsPerMillionTokens: number;
  /** RMB per 1,000,000 cached input tokens. 0 when the column is absent. */
  cachedRmbPerMillionTokens: number;
  /** Fixed compute points per successful image. Not RMB. */
  imageCreditsPerGeneration: number;
  markupRatio: number;
  enabled: boolean;
  visible: boolean;
};

type ModelPricingRow = {
  model_id: string;
  billing_type: string | null;
  input_credits_per_million_tokens: number | string | null;
  output_credits_per_million_tokens: number | string | null;
  cached_input_rmb_per_million_tokens?: number | string | null;
  image_credits_per_generation: number | string | null;
  markup_ratio: number | string | null;
  enabled: boolean | null;
  visible: boolean | null;
  billing_mode?: string | null;
  input_per_1k?: number | string | null;
  output_per_1k?: number | string | null;
  billable?: boolean | null;
  markup_multiplier?: number | string | null;
};

/** Static per-image credit pricing fallback when DB has no enabled row. */
const DEFAULT_IMAGE_MODEL_CREDITS: Record<string, number> = {
  "nano-banana": 1,
  "nano-banana-fast": 1,
  "nano-banana-2": 3,
  "gpt-image-2": 600,
  "gpt-image-2-vip": 1300,
};

export const DEFAULT_IMAGE_MODEL_ALLOWLIST = new Set([
  ...Object.keys(DEFAULT_IMAGE_MODEL_CREDITS),
  ...STATIC_IMAGE_MODEL_IDS,
]);

function toNumber(value: string | number | null | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function resolveMarkupRatio(row: ModelPricingRow): number {
  const ratio = toNumber(row.markup_ratio);
  if (ratio > 0) return ratio;
  const legacy = toNumber(row.markup_multiplier);
  return legacy > 0 ? legacy : 1;
}

function resolveBillingType(row: ModelPricingRow): ModelBillingType {
  if (row.billing_type === "video") return "video";
  if (row.billing_type === "image") return "image";
  if (row.billing_type === "chat") return "chat";
  if (row.billing_mode === "per_image") return "image";
  return "chat";
}

/** Stored chat rates are already RMB per 1,000,000 tokens. */
function resolveInputRmbPerMillion(row: ModelPricingRow): number {
  const fromP710 = toNumber(row.input_credits_per_million_tokens);
  if (fromP710 > 0) return fromP710;
  const legacyPer1k = toNumber(row.input_per_1k);
  return legacyPer1k > 0 ? legacyPer1k * 1000 : 0;
}

function resolveOutputRmbPerMillion(row: ModelPricingRow): number {
  const fromP710 = toNumber(row.output_credits_per_million_tokens);
  if (fromP710 > 0) return fromP710;
  const legacyPer1k = toNumber(row.output_per_1k);
  return legacyPer1k > 0 ? legacyPer1k * 1000 : 0;
}

function resolveCachedRmbPerMillion(row: ModelPricingRow): number {
  return toNumber(row.cached_input_rmb_per_million_tokens);
}

/** Image column is fixed compute points. Never rescale it by 10,000. */
function resolveImageCreditsPerGeneration(row: ModelPricingRow): number {
  const fromP710 = toNumber(row.image_credits_per_generation);
  if (fromP710 > 0) return fromP710;
  if (resolveBillingType(row) !== "image") return 0;
  const legacyBase = toNumber(row.input_per_1k);
  if (legacyBase <= 0) return 0;
  return legacyBase * resolveMarkupRatio(row);
}

function mapPricingRow(row: ModelPricingRow): ModelPricingConfig {
  return {
    modelId: row.model_id,
    billingType: resolveBillingType(row),
    inputCreditsPerMillionTokens: resolveInputRmbPerMillion(row),
    outputCreditsPerMillionTokens: resolveOutputRmbPerMillion(row),
    cachedRmbPerMillionTokens: resolveCachedRmbPerMillion(row),
    imageCreditsPerGeneration: resolveImageCreditsPerGeneration(row),
    markupRatio: resolveMarkupRatio(row),
    enabled: row.enabled === true || row.billable === true,
    visible: row.visible === true || row.billable === true,
  };
}

const PRICING_COLUMNS = `
      model_id,
      billing_type,
      input_credits_per_million_tokens,
      output_credits_per_million_tokens,
      image_credits_per_generation,
      markup_ratio,
      enabled,
      visible,
      billing_mode,
      input_per_1k,
      output_per_1k,
      billable,
      markup_multiplier
    `;

const PRICING_COLUMNS_WITH_CACHED = `
      ${PRICING_COLUMNS},
      cached_input_rmb_per_million_tokens
    `;

function missingCachedPriceColumn(message: string | undefined): boolean {
  return /cached_input_rmb_per_million_tokens/i.test(message ?? "");
}

async function loadPricingRow(
  modelId: string
): Promise<{ data: ModelPricingRow | null; error: { message: string } | null }> {
  const withCached = await supabase()
    .from("model_pricing")
    .select(PRICING_COLUMNS_WITH_CACHED)
    .eq("model_id", modelId)
    .maybeSingle();
  if (!withCached.error) {
    return {
      data: (withCached.data as ModelPricingRow | null) ?? null,
      error: null,
    };
  }
  if (!missingCachedPriceColumn(withCached.error.message)) {
    return { data: null, error: withCached.error };
  }
  const plain = await supabase()
    .from("model_pricing")
    .select(PRICING_COLUMNS)
    .eq("model_id", modelId)
    .maybeSingle();
  return {
    data: (plain.data as ModelPricingRow | null) ?? null,
    error: plain.error,
  };
}

/**
 * Load enabled model_pricing for billing.
 * Returns null when no active DB row exists — callers should fall back to defaults.
 */
export async function getModelPricing(
  modelId: string
): Promise<ModelPricingConfig | null> {
  const { data, error } = await loadPricingRow(modelId);

  if (error) {
    log.warn("model_pricing_query_failed", {
      code: "model_pricing_query_failed",
      message: error.message,
      model: modelId,
    });
    return null;
  }

  if (!data) return null;

  const mapped = mapPricingRow(data);
  if (!mapped.enabled) return null;
  return mapped;
}

export function videoBillingNotAvailableError(modelId: string): ApiError {
  return new ApiError({
    status: 400,
    message: `Video billing is not available for ${modelId}.`,
    publicMessage: "视频计费尚未开放。",
    code: VIDEO_BILLING_NOT_AVAILABLE_CODE,
    type: "invalid_request_error",
  });
}

export async function isBlockedVideoModel(modelId: string): Promise<boolean> {
  const resolved = resolveChatModel(modelId);
  const ids = [...new Set([modelId, resolved.canonicalId].filter(Boolean))];
  for (const id of ids) {
    const [modelResult, pricingResult] = await Promise.all([
      supabase().from("models").select("model_type").eq("id", id).maybeSingle(),
      supabase()
        .from("model_pricing")
        .select("billing_type")
        .eq("model_id", id)
        .maybeSingle(),
    ]);
    if (modelResult.error || pricingResult.error) {
      log.warn("video_settlement_guard_query_failed", {
        code: "video_settlement_guard_query_failed",
        model: id,
        message: modelResult.error?.message ?? pricingResult.error?.message,
      });
      continue;
    }
    const modelType =
      modelResult.data && typeof modelResult.data.model_type === "string"
        ? modelResult.data.model_type
        : null;
    const billingType =
      pricingResult.data && typeof pricingResult.data.billing_type === "string"
        ? pricingResult.data.billing_type
        : null;
    if (isVideoBlockedFromSettlement({ billingType, modelType })) return true;
  }
  return false;
}

export type PublicModelPricingItem = {
  model_id: string;
  display_name: string | null;
  model_type: string | null;
  billing_type: ModelBillingType;
  input_credits_per_million_tokens: number | null;
  output_credits_per_million_tokens: number | null;
  image_credits_per_generation: number | null;
  updated_at: string | null;
};

type PublicCatalogModelRow = {
  id: string;
  display_name: string | null;
  model_type: string | null;
  sort_order: number | string | null;
  model_pricing:
    | PublicPricingJoinRow
    | PublicPricingJoinRow[]
    | null
    | undefined;
};

type PublicPricingJoinRow = ModelPricingRow & {
  updated_at: string | null;
};

function pickJoinPricing(
  pricing: PublicCatalogModelRow["model_pricing"]
): PublicPricingJoinRow | null {
  if (!pricing) return null;
  if (Array.isArray(pricing)) return pricing[0] ?? null;
  return pricing;
}

/** Visible catalog pricing for dashboard (no upstream fields). */
export async function listPublicModelPricing(): Promise<PublicModelPricingItem[]> {
  const { data, error } = await supabase()
    .from("models")
    .select(
      `
      id,
      display_name,
      model_type,
      sort_order,
      model_pricing (
        model_id,
        billing_type,
        input_credits_per_million_tokens,
        output_credits_per_million_tokens,
        image_credits_per_generation,
        markup_ratio,
        enabled,
        visible,
        updated_at,
        billing_mode,
        input_per_1k,
        output_per_1k,
        billable,
        markup_multiplier
      )
    `
    )
    .eq("enabled", true)
    .eq("visible", true)
    .order("sort_order", { ascending: true })
    .order("id", { ascending: true });

  if (error) {
    log.warn("public_model_pricing_list_failed", {
      code: "public_model_pricing_list_failed",
      message: error.message,
    });
    return [];
  }

  const items: PublicModelPricingItem[] = [];

  for (const row of (data ?? []) as PublicCatalogModelRow[]) {
    const pricing = pickJoinPricing(row.model_pricing);
    if (!pricing) continue;
    if (!(pricing.enabled === true || pricing.billable === true)) continue;
    if (!(pricing.visible === true || pricing.billable === true)) continue;

    const billingType = resolveBillingType(pricing);
    if (isVideoBlockedFromSettlement({
      billingType,
      modelType: row.model_type,
    })) {
      continue;
    }
    if (billingType === "image" && isUnavailableImageModel(row.id)) continue;

    items.push({
      model_id: row.id,
      display_name: row.display_name,
      model_type: row.model_type,
      billing_type: billingType,
      input_credits_per_million_tokens:
        billingType === "chat"
          ? resolveInputRmbPerMillion(pricing)
          : null,
      output_credits_per_million_tokens:
        billingType === "chat"
          ? resolveOutputRmbPerMillion(pricing)
          : null,
      image_credits_per_generation:
        billingType === "image"
          ? resolveImageCreditsPerGeneration(pricing)
          : null,
      updated_at: pricing.updated_at ?? null,
    });
  }

  return items;
}

export function priceChatCreditsFromConfig(
  config: ModelPricingConfig,
  inputTokens: number,
  outputTokens: number,
  cachedTokens = 0
): number {
  return quoteChatComputePoints({
    inputTokens,
    outputTokens,
    cachedTokens,
    inputRmbPerMillion: config.inputCreditsPerMillionTokens,
    outputRmbPerMillion: config.outputCreditsPerMillionTokens,
    cachedRmbPerMillion: config.cachedRmbPerMillionTokens,
    markupRatio: config.markupRatio,
  });
}

export function priceImageCreditsFromConfig(config: ModelPricingConfig): number {
  return imageFixedChargePoints(
    config.imageCreditsPerGeneration,
    config.markupRatio
  );
}

/** Chat token points — DB model_pricing rates are RMB per 1,000,000 tokens. */
export async function priceCreditsFor(
  model: string,
  inputTokens: number,
  outputTokens: number,
  tenantId?: string | null,
  cachedTokens = 0
): Promise<number> {
  if (await isBlockedVideoModel(model)) {
    throw videoBillingNotAvailableError(model);
  }
  const fromDb = await getModelPricing(model);
  if (fromDb?.billingType === "video") {
    throw videoBillingNotAvailableError(model);
  }
  if (fromDb?.billingType === "chat") {
    let { totalRmb } = chatUsageRmb({
      inputTokens,
      outputTokens,
      cachedTokens,
      inputRmbPerMillion: fromDb.inputCreditsPerMillionTokens,
      outputRmbPerMillion: fromDb.outputCreditsPerMillionTokens,
      cachedRmbPerMillion: fromDb.cachedRmbPerMillionTokens,
    });
    const markup = fromDb.markupRatio > 0 ? fromDb.markupRatio : 1;
    totalRmb *= markup;
    if (tenantId && totalRmb > 0) {
      const { getTenantPriceMultiplier } = await import("../tenants/resolve.js");
      const multiplier = await getTenantPriceMultiplier(tenantId, model);
      if (multiplier > 0) totalRmb *= multiplier;
    }
    return rmbToComputePoints(totalRmb);
  }
  const base = priceFor(model, inputTokens, outputTokens);
  if (!tenantId || !(base > 0)) return base;
  const { applyTenantPriceMultiplier } = await import("../tenants/resolve.js");
  return applyTenantPriceMultiplier(base, tenantId, model);
}

/** Fixed per-image credit cost — DB pricing first, then static catalog. */
export async function priceCreditsForImage(
  model: string,
  tenantId?: string | null
): Promise<number> {
  if (await isBlockedVideoModel(model)) {
    throw videoBillingNotAvailableError(model);
  }
  const fromDb = await getModelPricing(model);
  if (fromDb?.billingType === "video") {
    throw videoBillingNotAvailableError(model);
  }
  let base: number;
  if (fromDb?.billingType === "image") {
    base = priceImageCreditsFromConfig(fromDb);
  } else {
    base = DEFAULT_IMAGE_MODEL_CREDITS[model] ?? 0;
  }
  if (!tenantId || !(base > 0)) return base;
  const { applyTenantPriceMultiplier } = await import("../tenants/resolve.js");
  return applyTenantPriceMultiplier(base, tenantId, model);
}

export async function isModelAllowedForChat(model: string): Promise<boolean> {
  const resolved = resolveChatModel(model);
  if (isHiddenInternalModel(resolved.canonicalId)) return false;
  if (resolved.isAlias) return true;

  const fromDb = await isModelAllowedFromDb(resolved.canonicalId, "chat");
  if (fromDb !== null) return fromDb;

  const config = getModelConfig(resolved.canonicalId);
  return Boolean(config?.enabled && config.kind === "chat");
}

export async function isModelAllowedForImage(model: string): Promise<boolean> {
  if (isHiddenInternalModel(model)) return false;
  if (isKnownChatModelKind(model)) return false;
  // Hard deny — overrides DB enabled rows for temporarily unavailable SKUs.
  if (isUnavailableImageModel(model)) return false;

  const fromDb = await isModelAllowedFromDb(model, "image");
  if (fromDb !== null) return fromDb;

  const config = getModelConfig(model);
  return Boolean(
    config?.enabled &&
      config.kind === "image" &&
      DEFAULT_IMAGE_MODEL_ALLOWLIST.has(model)
  );
}

/** Chat models customers can switch to when validation fails. */
export async function listAvailableChatModelIds(): Promise<string[]> {
  const fromDb = await listAvailableModelIdsFromDb("chat");
  if (fromDb !== null) {
    return fromDb.filter(
      (id) => !isHiddenInternalModel(id) && !isSlowExperimentalChatModel(id)
    );
  }
  return listStaticSuggestedChatModelIds();
}

/** Image models customers can switch to when validation fails. */
export async function listAvailableImageModelIds(): Promise<string[]> {
  const fromDb = await listAvailableModelIdsFromDb("image");
  if (fromDb !== null) {
    return fromDb.filter(
      (id) => !isHiddenInternalModel(id) && !isUnavailableImageModel(id)
    );
  }
  return listStaticSuggestedImageModelIds().filter(
    (id) => !isUnavailableImageModel(id)
  );
}

async function listAvailableModelIdsFromDb(
  billingType: ModelBillingType
): Promise<string[] | null> {
  const { data, error } = await supabase()
    .from("models")
    .select(
      `
      id,
      enabled,
      visible,
      model_type,
      model_pricing (
        enabled,
        billable,
        billing_type,
        billing_mode
      )
    `
    )
    .eq("enabled", true)
    .eq("visible", true)
    .order("sort_order", { ascending: true })
    .order("id", { ascending: true });

  if (error) {
    log.warn("available_models_query_failed", {
      code: "available_models_query_failed",
      message: error.message,
      billingType,
    });
    return null;
  }

  if (!data?.length) return null;

  const ids: string[] = [];

  for (const row of data as Array<{
    id: string;
    model_type: string | null;
    model_pricing:
      | {
          enabled: boolean | null;
          billable: boolean | null;
          billing_type: string | null;
          billing_mode: string | null;
        }
      | Array<{
          enabled: boolean | null;
          billable: boolean | null;
          billing_type: string | null;
          billing_mode: string | null;
        }>
      | null;
  }>) {
    if (isHiddenInternalModel(row.id)) continue;

    const pricing = Array.isArray(row.model_pricing)
      ? row.model_pricing[0]
      : row.model_pricing;
    if (!pricing) continue;
    if (!(pricing.enabled === true || pricing.billable === true)) continue;

    if (isVideoBlockedFromSettlement({
      billingType: pricing.billing_type,
      modelType: row.model_type,
    })) {
      continue;
    }

    const resolvedType =
      pricing.billing_type === "image" || pricing.billing_mode === "per_image"
        ? "image"
        : "chat";
    const modelType = row.model_type === "image" ? "image" : resolvedType;

    if (billingType === "image" && modelType !== "image") continue;
    if (billingType === "chat" && modelType === "image") continue;

    ids.push(row.id);
  }

  if (billingType === "chat") {
    const aliases = listAliasModelsForCatalog().map((row) => row.id);
    const aliasSet = new Set(aliases);
    return [...aliases, ...ids.filter((id) => !aliasSet.has(id))];
  }

  return ids;
}

async function isModelAllowedFromDb(
  model: string,
  billingType: ModelBillingType
): Promise<boolean | null> {
  if (isHiddenInternalModel(model)) return false;

  const [modelResult, pricingResult] = await Promise.all([
    supabase()
      .from("models")
      .select("enabled, visible, model_type")
      .eq("id", model)
      .maybeSingle(),
    supabase()
      .from("model_pricing")
      .select(
        "enabled, visible, billing_type, billing_mode, billable, input_credits_per_million_tokens, output_credits_per_million_tokens, image_credits_per_generation, input_per_1k, output_per_1k"
      )
      .eq("model_id", model)
      .maybeSingle(),
  ]);

  if (modelResult.error || pricingResult.error) {
    log.warn("model_allowlist_query_failed", {
      code: "model_allowlist_query_failed",
      message: modelResult.error?.message ?? pricingResult.error?.message,
      model,
    });
    return null;
  }

  if (!modelResult.data || !pricingResult.data) return null;

  const pricing = pricingResult.data as {
    enabled: boolean | null;
    visible: boolean | null;
    billing_type: string | null;
    billing_mode: string | null;
    billable: boolean | null;
    input_credits_per_million_tokens?: number | string | null;
    output_credits_per_million_tokens?: number | string | null;
    image_credits_per_generation?: number | string | null;
    input_per_1k?: number | string | null;
    output_per_1k?: number | string | null;
  };

  const pricingEnabled = pricing.enabled === true || pricing.billable === true;
  // visible=false still allows an enabled, priced model to be called.
  // Public lists check visible separately.
  const modelEnabled = modelResult.data.enabled === true;
  const modelType = modelResult.data.model_type;
  if (
    isVideoBlockedFromSettlement({
      billingType: pricing.billing_type,
      modelType,
    })
  ) {
    return false;
  }
  const resolvedType =
    pricing.billing_type === "image" || pricing.billing_mode === "per_image"
      ? "image"
      : "chat";
  const asNumber = (value: number | string | null | undefined): number => {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
  };
  const inputCredits =
    asNumber(pricing.input_credits_per_million_tokens) ||
    asNumber(pricing.input_per_1k) * 1000;
  const outputCredits =
    asNumber(pricing.output_credits_per_million_tokens) ||
    asNumber(pricing.output_per_1k) * 1000;
  const imageCredits =
    asNumber(pricing.image_credits_per_generation) ||
    (resolvedType === "image" ? asNumber(pricing.input_per_1k) : 0);
  const priceType = modelType === "image" || resolvedType === "image" ? "image" : "chat";
  const callable = isModelCallable({
    enabled: modelEnabled,
    pricing_enabled: pricingEnabled,
    model_type: priceType,
    input_credits_per_million_tokens: inputCredits,
    output_credits_per_million_tokens: outputCredits,
    image_credits_per_generation: imageCredits,
  });

  if (billingType === "image") {
    return callable && (modelType === "image" || resolvedType === "image");
  }

  if (modelType === "image" || resolvedType === "image") return false;
  return callable;
}

export type OpenAiModelListItem = {
  id: string;
  object: "model";
  created: number;
  owned_by: string;
  /** Cherry Studio / Chatbox display label (does not change request model id). */
  name: string;
  display_name: string;
  title: string;
  /** Present when id is a consumer compatibility alias. */
  alias_of?: string;
  /** P970/P971 — OpenAI-compatible capability markers for Cursor / clients. */
  capabilities?: {
    chat: boolean;
    stream: boolean;
    /** true = LIVE-verified whitelist only (P974); never default-true from theory. */
    tools: boolean;
    image: boolean;
    coding: boolean;
  };
};

type ModelRow = {
  id: string;
  created?: number | string | null;
  created_at?: string | null;
  owned_by?: string | null;
  display_name?: string | null;
};

const DEFAULT_OWNED_BY = "tokfai";

function withClientDisplayFields(
  item: Omit<OpenAiModelListItem, "name" | "display_name" | "title" | "capabilities"> & {
    display_name?: string | null;
    capabilities?: OpenAiModelListItem["capabilities"];
  }
): OpenAiModelListItem {
  const label = tokfaiClientDisplayName(item.id, item.display_name);
  return {
    id: item.id,
    object: "model",
    created: item.created,
    owned_by: item.owned_by,
    name: label,
    display_name: label,
    title: label,
    ...(item.alias_of ? { alias_of: item.alias_of } : {}),
    capabilities: item.capabilities ?? resolveModelCapabilityFlags(item.id),
  };
}

/**
 * Visible catalog for GET /v1/models.
 *
 * OpenAI-compatible chat clients only see concrete text/chat models that are
 * enabled+visible in DB (or static fallback). Compatibility aliases
 * (auto-*, gpt-5-pro, gpt-5.4-pro, …) stay callable via chat routing but are
 * not advertised here. Image-only models stay on Image Workbench /
 * POST /v1/images/generations — not this list.
 */
export async function listCatalogModels(): Promise<OpenAiModelListItem[]> {
  const now = Math.floor(Date.now() / 1000);

  const [chatIds, fromDb] = await Promise.all([
    listAvailableChatModelIds(),
    listCatalogModelsFromDb(),
  ]);

  const callableIds = new Set<string>(
    chatIds.filter((id) => !isDeniedPublicModelId(id))
  );

  const dbById = new Map(
    (fromDb ?? [])
      .filter((row) => !isDeniedPublicModelId(row.id))
      .map((row) => [row.id, row])
  );

  const concrete: OpenAiModelListItem[] = [];
  for (const id of callableIds) {
    if (isHiddenInternalModel(id)) continue;
    if (isDeniedPublicModelId(id)) continue;
    const fromRow = dbById.get(id);
    if (fromRow) {
      concrete.push(fromRow);
      continue;
    }
    concrete.push(
      withClientDisplayFields({
        id,
        object: "model",
        created: now,
        owned_by: DEFAULT_OWNED_BY,
      })
    );
  }

  // Preserve DB sort_order when available; otherwise keep stable id order.
  if (fromDb?.length) {
    const order = new Map(
      fromDb
        .filter((row) => !isDeniedPublicModelId(row.id))
        .map((row, index) => [row.id, index])
    );
    concrete.sort((a, b) => {
      const ai = order.get(a.id);
      const bi = order.get(b.id);
      if (ai == null && bi == null) return a.id.localeCompare(b.id);
      if (ai == null) return 1;
      if (bi == null) return -1;
      return ai - bi;
    });
  }

  return filterPublicModelsList(concrete);
}

async function listCatalogModelsFromDb(): Promise<OpenAiModelListItem[] | null> {
  const { data, error } = await supabase()
    .from("models")
    .select("id, created, created_at, owned_by, display_name")
    .eq("enabled", true)
    .eq("visible", true)
    .order("sort_order", { ascending: true });

  if (error) {
    log.warn("models_catalog_query_failed", {
      code: "models_catalog_query_failed",
      message: error.message,
    });
    return null;
  }

  if (!data?.length) return null;

  return data.map((row) => toOpenAiModelListItem(row as ModelRow));
}

function toOpenAiModelListItem(row: ModelRow): OpenAiModelListItem {
  return withClientDisplayFields({
    id: row.id,
    object: "model",
    created: resolveCreatedUnix(row),
    owned_by:
      typeof row.owned_by === "string" && row.owned_by.length > 0
        ? row.owned_by
        : DEFAULT_OWNED_BY,
    display_name: row.display_name,
  });
}

function resolveCreatedUnix(row: ModelRow): number {
  if (typeof row.created === "number" && Number.isFinite(row.created)) {
    return Math.trunc(row.created);
  }
  if (typeof row.created === "string" && row.created.trim() !== "") {
    const parsed = Number(row.created);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  if (typeof row.created_at === "string" && row.created_at.length > 0) {
    const ms = Date.parse(row.created_at);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return Math.floor(Date.now() / 1000);
}

export { DEFAULT_IMAGE_MODEL_ID } from "./modelRegistry.js";
