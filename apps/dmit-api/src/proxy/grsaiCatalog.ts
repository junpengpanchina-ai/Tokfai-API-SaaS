/**
 * GRSAI catalog sync rules. Pure functions: no network and no billing writes.
 * Chat sale prices stay on the existing chat path.
 */

import {
  DEFAULT_VIDEO_TARGET_GROSS_MARGIN,
  maxActivePointsPerRmb,
  minSafeSalePoints,
  suggestedSalePoints,
  type RechargePlanRateInput,
} from "../video/videoProfit.js";

export type SyncedModelType = "chat" | "image" | "video" | "other";
export type UpstreamStatus = "available" | "maintenance" | "delisted";
export type CostUnit = "per_request" | "per_second";

export type SyncedModel = {
  model_id: string;
  display_name: string | null;
  owned_by: string | null;
  model_type: SyncedModelType;
  upstream_status: UpstreamStatus;
  capabilities: Record<string, unknown>;
  cost_rmb: number | null;
  cost_unit: CostUnit | null;
  sale_points: number | null;
  sale_unit: CostUnit | null;
  sellable: boolean;
};

const TYPES = new Set<SyncedModelType>(["chat", "image", "video", "other"]);
const MAINTENANCE = new Set(["maintenance", "maintain", "disabled", "offline", "unavailable"]);
const DELISTED = new Set(["delisted", "removed", "deleted"]);

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function money(value: unknown): number | null {
  const amount = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

export function readUpstreamStatus(row: Record<string, unknown>): UpstreamStatus {
  const raw = text(row.status) ?? text(row.state) ?? text(row.upstream_status);
  const token = raw?.toLowerCase() ?? "";
  if (DELISTED.has(token)) return "delisted";
  if (MAINTENANCE.has(token) || row.enabled === false || row.available === false) return "maintenance";
  return "available";
}

export function readCostUnit(row: Record<string, unknown>, modelType: SyncedModelType): CostUnit | null {
  const raw = (text(row.cost_unit) ?? text(row.billing_unit) ?? text(row.unit) ?? "").toLowerCase();
  if (raw === "per_second" || raw === "second" || raw === "seconds") return "per_second";
  if (raw === "per_request" || raw === "request" || raw === "generation") return "per_request";
  if (modelType === "video") return "per_second";
  if (modelType === "image" || modelType === "other") return "per_request";
  return null;
}

export function readUpstreamCost(row: Record<string, unknown>): number | null {
  for (const key of ["cost_rmb", "upstream_cost_rmb", "price_rmb", "cost", "price"]) {
    const amount = money(row[key]);
    if (amount != null) return amount;
  }
  return null;
}

export function parseSyncedModel(row: Record<string, unknown>): SyncedModel | null {
  const modelId = text(row.id) ?? text(row.model) ?? text(row.model_id);
  if (!modelId) return null;
  const typeToken = (text(row.model_type) ?? text(row.type) ?? "other").toLowerCase();
  const modelType = TYPES.has(typeToken as SyncedModelType) ? (typeToken as SyncedModelType) : "other";
  const capabilities = row.capabilities && typeof row.capabilities === "object" && !Array.isArray(row.capabilities)
    ? (row.capabilities as Record<string, unknown>)
    : {};
  return {
    model_id: modelId,
    display_name: text(row.display_name) ?? text(row.name),
    owned_by: text(row.owned_by),
    model_type: modelType,
    upstream_status: readUpstreamStatus(row),
    capabilities,
    cost_rmb: readUpstreamCost(row),
    cost_unit: readCostUnit(row, modelType),
    sale_points: null,
    sale_unit: null,
    sellable: false,
  };
}

export function quoteSyncedSale(
  model: Pick<SyncedModel, "model_type" | "upstream_status" | "cost_rmb" | "cost_unit">,
  plans: RechargePlanRateInput[]
): { sellable: boolean; sale_points: number | null; sale_unit: CostUnit | null; reason: string | null } {
  if (model.model_type === "chat") {
    return { sellable: false, sale_points: null, sale_unit: null, reason: "chat_uses_existing_billing" };
  }
  if (model.upstream_status !== "available") {
    return { sellable: false, sale_points: null, sale_unit: null, reason: model.upstream_status };
  }
  if (model.cost_rmb == null || model.cost_rmb <= 0 || model.cost_unit == null) {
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
  if (saleUnit === "per_request") return Math.ceil(salePoints);
  if (duration == null || !Number.isInteger(duration) || duration <= 0) return null;
  return Math.ceil(salePoints * duration);
}

export function settlementForUpstreamStatus(status: string): "charge" | "refund" | "hold" {
  const token = status.trim().toLowerCase();
  if (token === "succeeded" || token === "success") return "charge";
  if (token === "failed" || token === "failure" || token === "violation" || token === "error") return "refund";
  return "hold";
}

export function buildProxyForwardBody(body: Record<string, unknown>): Record<string, unknown> | null {
  const model = text(body.model);
  if (!model) return null;
  const forwarded: Record<string, unknown> = { ...body, model };
  delete forwarded.api_key;
  delete forwarded.apiKey;
  delete forwarded.authorization;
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
    sale_points: model.sale_points,
    sale_unit: model.sale_unit,
    owned_by: model.owned_by,
  };
}

export function hideUnavailablePublicModels<T extends { id: string }>(
  models: T[],
  synced: Array<Pick<SyncedModel, "model_id" | "upstream_status">>
): T[] {
  const blocked = new Set(
    synced.filter((row) => row.upstream_status === "delisted" || row.upstream_status === "maintenance").map((row) => row.model_id)
  );
  return models.filter((model) => !blocked.has(model.id));
}
