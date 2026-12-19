/**
 * GRSAI catalog sync rules. Pure functions: no network and no billing writes.
 * Chat token prices stay on the existing chat path.
 */

import {
  DEFAULT_VIDEO_TARGET_GROSS_MARGIN,
  maxActivePointsPerRmb,
  minSafeSalePoints,
  suggestedSalePoints,
  type RechargePlanRateInput,
} from "../video/videoProfit.js";

export type SyncedModelType = "chat" | "image" | "video" | "multimodal" | "other";
export type UpstreamStatus = "available" | "maintenance" | "delisted";
export type CostUnit = "per_request" | "per_second" | "token";

export type SyncedModel = {
  model_id: string;
  display_name: string | null;
  owned_by: string | null;
  model_type: SyncedModelType;
  upstream_status: UpstreamStatus;
  capabilities: Record<string, unknown>;
  cost_rmb: number | null;
  cost_unit: CostUnit | null;
  input_cost_rmb: number | null;
  output_cost_rmb: number | null;
  sale_points: number | null;
  sale_unit: CostUnit | null;
  sellable: boolean;
};

const MAINTENANCE = new Set(["maintenance", "maintain", "disabled", "offline", "unavailable"]);
const DELISTED = new Set(["delisted", "removed", "deleted"]);

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function money(value: unknown): number | null {
  const amount = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

function nested(row: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = row[key];
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function readModelType(row: Record<string, unknown>): SyncedModelType {
  for (const key of ["model_type", "type", "modality"] as const) {
    const token = text(row[key])?.toLowerCase() ?? "";
    if (!token || token === "model") continue;
    if (token === "chat" || token === "text" || token === "llm") return "chat";
    if (token === "image") return "image";
    if (token === "video") return "video";
    if (token === "multimodal" || token === "vision" || token === "vlm") return "multimodal";
    return "other";
  }
  return "other";
}

export function readUpstreamStatus(row: Record<string, unknown>): UpstreamStatus {
  const raw = text(row.status) ?? text(row.state) ?? text(row.upstream_status);
  const token = raw?.toLowerCase() ?? "";
  if (DELISTED.has(token)) return "delisted";
  if (MAINTENANCE.has(token) || row.enabled === false || row.available === false) return "maintenance";
  return "available";
}

export function readExplicitCostUnit(row: Record<string, unknown>): CostUnit | null {
  const raw = (text(row.cost_unit) ?? text(row.billing_unit) ?? text(row.unit) ?? "").toLowerCase();
  if (raw === "per_second" || raw === "second" || raw === "seconds") return "per_second";
  if (raw === "per_request" || raw === "per_generation" || raw === "request" || raw === "generation") return "per_request";
  if (raw === "token" || raw === "tokens" || raw === "per_token") return "token";
  return null;
}

export function readTokenCosts(row: Record<string, unknown>): { input: number | null; output: number | null } {
  const pricing = nested(row, "pricing") ?? nested(row, "cost") ?? {};
  const input = money(row.input_cost_rmb) ?? money(row.input_rmb_per_million) ?? money(row.input_price) ?? money(pricing.input) ?? money(pricing.input_rmb);
  const output = money(row.output_cost_rmb) ?? money(row.output_rmb_per_million) ?? money(row.output_price) ?? money(pricing.output) ?? money(pricing.output_rmb);
  return { input, output };
}

export function readScalarCost(row: Record<string, unknown>): number | null {
  for (const key of ["cost_rmb", "upstream_cost_rmb", "price_rmb", "generation_cost_rmb"]) {
    const amount = money(row[key]);
    if (amount != null) return amount;
  }
  const pricing = nested(row, "pricing");
  return money(pricing?.generation) ?? money(pricing?.per_request) ?? money(pricing?.per_second);
}

export function parseSyncedModel(row: Record<string, unknown>): SyncedModel | null {
  const modelId = text(row.id) ?? text(row.model) ?? text(row.model_id);
  if (!modelId) return null;
  const modelType = readModelType(row);
  const tokens = readTokenCosts(row);
  const explicitUnit = readExplicitCostUnit(row);
  const scalar = readScalarCost(row);
  let costUnit: CostUnit | null = explicitUnit;
  let costRmb = scalar;
  if ((modelType === "chat" || modelType === "multimodal") && tokens.input != null && tokens.output != null) {
    costUnit = "token";
    costRmb = null;
  } else if (modelType === "image" && scalar != null && explicitUnit == null) {
    costUnit = "per_request";
  } else if (modelType === "chat") {
    costUnit = tokens.input != null && tokens.output != null ? "token" : null;
    costRmb = null;
  }
  const capabilities = nested(row, "capabilities") ?? {};
  return {
    model_id: modelId,
    display_name: text(row.display_name) ?? text(row.name),
    owned_by: text(row.owned_by),
    model_type: modelType,
    upstream_status: readUpstreamStatus(row),
    capabilities,
    cost_rmb: costRmb,
    cost_unit: costUnit,
    input_cost_rmb: tokens.input,
    output_cost_rmb: tokens.output,
    sale_points: null,
    sale_unit: null,
    sellable: false,
  };
}

export function quoteSyncedSale(
  model: Pick<SyncedModel, "model_type" | "upstream_status" | "cost_rmb" | "cost_unit" | "input_cost_rmb" | "output_cost_rmb">,
  plans: RechargePlanRateInput[]
): { sellable: boolean; sale_points: number | null; sale_unit: CostUnit | null; reason: string | null } {
  if (model.upstream_status !== "available") {
    return { sellable: false, sale_points: null, sale_unit: null, reason: model.upstream_status };
  }
  if (model.cost_unit === "token") {
    if (model.input_cost_rmb == null || model.output_cost_rmb == null) {
      return { sellable: false, sale_points: null, sale_unit: null, reason: "cost_missing" };
    }
    return { sellable: true, sale_points: null, sale_unit: "token", reason: null };
  }
  if (model.model_type === "chat") {
    return { sellable: false, sale_points: null, sale_unit: null, reason: "cost_missing" };
  }
  if (model.cost_rmb == null || model.cost_rmb <= 0 || model.cost_unit == null) {
    return { sellable: false, sale_points: null, sale_unit: null, reason: "cost_missing" };
  }
  if (model.model_type === "video" && model.cost_unit !== "per_second" && model.cost_unit !== "per_request") {
    return { sellable: false, sale_points: null, sale_unit: null, reason: "cost_missing" };
  }
  const rate = maxActivePointsPerRmb(plans);
  if (rate == null) return { sellable: false, sale_points: null, sale_unit: null, reason: "recharge_plan_missing" };
  const salePoints = suggestedSalePoints(minSafeSalePoints(model.cost_rmb, DEFAULT_VIDEO_TARGET_GROSS_MARGIN, rate));
  return { sellable: true, sale_points: salePoints, sale_unit: model.cost_unit, reason: null };
}

export function applySaleQuote(model: SyncedModel, plans: RechargePlanRateInput[]): SyncedModel {
  const quote = quoteSyncedSale(model, plans);
  return {
    ...model,
    sale_points: quote.sale_points,
    sale_unit: quote.sale_unit,
    sellable: quote.sellable,
  };
}

export function planCatalogSync(previousIds: string[], upstreamRows: Record<string, unknown>[], plans: RechargePlanRateInput[]): {
  upserts: SyncedModel[];
  delisted: string[];
} {
  const upserts: SyncedModel[] = [];
  const seen = new Set<string>();
  for (const row of upstreamRows) {
    const parsed = parseSyncedModel(row);
    if (!parsed || seen.has(parsed.model_id)) continue;
    seen.add(parsed.model_id);
    upserts.push(applySaleQuote(parsed, plans));
  }
  const delisted = previousIds.filter((id) => !seen.has(id));
  return { upserts, delisted };
}

export function reservedProxyPoints(salePoints: number, saleUnit: CostUnit, duration: number | null): number | null {
  if (!(salePoints > 0)) return null;
  if (saleUnit === "token") return null;
  if (saleUnit === "per_request") return Math.ceil(salePoints);
  if (duration == null || !Number.isInteger(duration) || duration <= 0) return null;
  return Math.ceil(salePoints * duration);
}

export function settlementForUpstreamStatus(status: string): "charge" | "refund" | "hold" {
  const token = status.trim().toLowerCase();
  if (token === "succeeded" || token === "success") return "charge";
  if (token === "failed" || token === "failure" || token === "violation" || token === "error" || token === "cancelled" || token === "canceled") {
    return "refund";
  }
  return "hold";
}

export function refundStatus(status: string): "failed" | "violation" | "cancelled" {
  const token = status.trim().toLowerCase();
  if (token === "violation") return "violation";
  if (token === "cancelled" || token === "canceled") return "cancelled";
  return "failed";
}

export function buildProxyForwardBody(body: Record<string, unknown>): Record<string, unknown> | null {
  const model = text(body.model);
  if (!model) return null;
  const forwarded: Record<string, unknown> = { ...body, model };
  delete forwarded.api_key;
  delete forwarded.apiKey;
  delete forwarded.authorization;
  delete forwarded.request_id;
  return forwarded;
}

export function toSeoRecord(model: SyncedModel): Record<string, unknown> {
  return {
    id: model.model_id,
    name: model.display_name ?? model.model_id,
    model_type: model.model_type,
    status: model.upstream_status,
    capabilities: model.capabilities,
    sellable: model.sellable,
    sale_unit: model.sale_unit,
    owned_by: model.owned_by,
  };
}

export function keepSellablePublicModels<T extends { id: string }>(
  models: T[],
  synced: Array<Pick<SyncedModel, "model_id" | "upstream_status" | "sellable">>
): T[] {
  const allowed = new Set(
    synced.filter((row) => row.sellable && row.upstream_status === "available").map((row) => row.model_id)
  );
  return models.filter((model) => allowed.has(model.id));
}
