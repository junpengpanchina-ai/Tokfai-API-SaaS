/** Conservative video margin from active recharge plans. No fixed points-per-RMB constant. */

export const DEFAULT_VIDEO_TARGET_GROSS_MARGIN = 0.3;
export const VIDEO_WARN_GROSS_MARGIN = 0.35;
export const VIDEO_SALE_POINT_STEP = 50;

export type VideoProfitBlock =
  | "missing_variant_cost"
  | "upstream_cost_missing"
  | "recharge_plan_missing"
  | "sale_price_missing"
  | "sale_unit_missing"
  | "negative_margin"
  | "margin_below_floor"
  | "margin_below_warning"
  | "provider_unconfigured"
  | "route_disabled";

export type RechargePlanRateInput = {
  amount_cents: number;
  credits: number;
  currency?: string | null;
  enabled: boolean;
  visible: boolean;
  archived_at?: string | null;
};

export type VideoProfitInput = {
  salePoints: number | null;
  saleUnit: string | null;
  upstreamCostRmb: number | null;
  costUnit: string | null;
  plans: RechargePlanRateInput[];
  targetGrossMargin: number;
  routeEnabled: boolean;
  upstreamConfigured: boolean;
  protocolConfirmed: boolean;
  /** False when this resolution has no exact cost row. Omitted keeps the legacy missing-cost block. */
  variantCostMatched?: boolean;
};

export type VariantCostRow = {
  model_id: string;
  variant_key?: string | null;
  video_unit: string | null;
  video_rmb_per_unit: number | string | null;
  effective_from?: string | null;
};

/** Exact model + resolution + unit. A null key or another resolution is not a match. */
export function selectVariantCost<T extends VariantCostRow>(
  costs: T[],
  modelId: string,
  variantKey: string | null | undefined,
  saleUnit: string | null
): T | undefined {
  const key = variantKey?.trim() ?? "";
  if (!key || !saleUnit) return undefined;
  return costs
    .filter((row) => row.model_id === modelId && row.variant_key === key && row.video_unit === saleUnit)
    .sort((left, right) => String(right.effective_from ?? "").localeCompare(String(left.effective_from ?? "")))[0];
}

export type VideoProfitQuote = {
  max_active_points_per_rmb: number | null;
  floor_revenue_rmb: number | null;
  floor_gross_profit_rmb: number | null;
  floor_gross_margin: number | null;
  target_gross_margin: number;
  min_safe_sale_points: number | null;
  suggested_sale_points: number | null;
  allow_enable: boolean;
  blocks: VideoProfitBlock[];
};

export function assertTargetGrossMargin(value: number): number {
  if (!Number.isFinite(value) || value <= 0 || value >= 0.8) {
    throw new Error("invalid_target_gross_margin");
  }
  return value;
}

export function activePointsPerRmb(plan: RechargePlanRateInput): number | null {
  const currency = (plan.currency ?? "cny").trim().toLowerCase();
  if (!plan.enabled || !plan.visible || plan.archived_at) return null;
  if (currency !== "cny") return null;
  if (!(plan.amount_cents > 0) || !(plan.credits > 0)) return null;
  return (plan.credits * 100) / plan.amount_cents;
}

export function maxActivePointsPerRmb(plans: RechargePlanRateInput[]): number | null {
  const rates = plans.map(activePointsPerRmb).filter((rate): rate is number => rate != null && Number.isFinite(rate) && rate > 0);
  if (rates.length === 0) return null;
  return Math.max(...rates);
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** ceil(cost / (1 - target) * pointsPerRmb), computed in integer micros. */
export function minSafeSalePoints(costRmb: number, targetGrossMargin: number, pointsPerRmb: number): number {
  const target = assertTargetGrossMargin(targetGrossMargin);
  if (!(costRmb > 0) || !(pointsPerRmb > 0)) throw new Error("invalid_profit_inputs");
  const costMicro = Math.round(costRmb * 1_000_000);
  const denom = 1_000_000 - Math.round(target * 1_000_000);
  const numerator = costMicro * pointsPerRmb;
  return Math.ceil(numerator / denom);
}

export function suggestedSalePoints(minSafe: number): number {
  if (!(minSafe > 0)) throw new Error("invalid_profit_inputs");
  return Math.ceil(minSafe / VIDEO_SALE_POINT_STEP) * VIDEO_SALE_POINT_STEP;
}

export function evaluateVideoProfit(input: VideoProfitInput): VideoProfitQuote {
  const target = Number.isFinite(input.targetGrossMargin) ? input.targetGrossMargin : DEFAULT_VIDEO_TARGET_GROSS_MARGIN;
  const blocks: VideoProfitBlock[] = [];
  const saleUnitOk = input.saleUnit === "per_second" || input.saleUnit === "per_request";
  const priceOk = typeof input.salePoints === "number" && input.salePoints > 0;
  const costOk = typeof input.upstreamCostRmb === "number" && input.upstreamCostRmb > 0 && input.costUnit === input.saleUnit && saleUnitOk;
  const pointsPerRmb = maxActivePointsPerRmb(input.plans);
  if (!saleUnitOk) blocks.push("sale_unit_missing");
  if (!priceOk) blocks.push("sale_price_missing");
  if (!costOk) blocks.push(input.variantCostMatched === false ? "missing_variant_cost" : "upstream_cost_missing");
  if (pointsPerRmb == null) blocks.push("recharge_plan_missing");
  if (!input.upstreamConfigured || !input.protocolConfirmed) blocks.push("provider_unconfigured");
  if (!input.routeEnabled) blocks.push("route_disabled");

  let floorRevenue: number | null = null;
  let floorProfit: number | null = null;
  let floorMargin: number | null = null;
  let minSafe: number | null = null;
  let suggested: number | null = null;
  if (priceOk && pointsPerRmb != null && assertTargetInRange(target)) {
    floorRevenue = round6(input.salePoints! / pointsPerRmb);
    if (costOk) {
      floorProfit = round6(floorRevenue - input.upstreamCostRmb!);
      floorMargin = floorRevenue > 0 ? round6(floorProfit / floorRevenue) : null;
    }
  }
  if (costOk && pointsPerRmb != null && assertTargetInRange(target)) {
    minSafe = minSafeSalePoints(input.upstreamCostRmb!, target, pointsPerRmb);
    suggested = suggestedSalePoints(minSafe);
    if (priceOk && floorProfit != null && floorProfit <= 0) blocks.push("negative_margin");
    else if (priceOk && input.salePoints! < minSafe) blocks.push("margin_below_floor");
  }
  const marginMicro = floorMargin == null ? null : Math.round(floorMargin * 1_000_000);
  if (
    marginMicro != null &&
    marginMicro >= Math.round(DEFAULT_VIDEO_TARGET_GROSS_MARGIN * 1_000_000) &&
    marginMicro < Math.round(VIDEO_WARN_GROSS_MARGIN * 1_000_000) &&
    !blocks.includes("negative_margin") &&
    !blocks.includes("margin_below_floor")
  ) {
    blocks.push("margin_below_warning");
  }
  const hardBlocks = blocks.filter((block) => block !== "margin_below_warning");
  return {
    max_active_points_per_rmb: pointsPerRmb,
    floor_revenue_rmb: floorRevenue,
    floor_gross_profit_rmb: floorProfit,
    floor_gross_margin: floorMargin,
    target_gross_margin: assertTargetInRange(target) ? target : DEFAULT_VIDEO_TARGET_GROSS_MARGIN,
    min_safe_sale_points: minSafe,
    suggested_sale_points: suggested,
    allow_enable: hardBlocks.length === 0 && assertTargetInRange(target),
    blocks,
  };
}

function assertTargetInRange(value: number): boolean {
  return Number.isFinite(value) && value > 0 && value < 0.8;
}

export type VideoAccessDecision = {
  allowed: boolean;
  mode: "public" | "canary" | "denied";
  code: "ok" | "route_disabled" | "variant_not_found";
};

export function parseVideoTestUserIds(raw: string | undefined): string[] {
  return [...new Set(String(raw ?? "").split(",").map((item) => item.trim()).filter(Boolean))];
}

export function profitMathAllows(quote: VideoProfitQuote): boolean {
  return !quote.blocks.some((block) =>
    block !== "route_disabled" && block !== "provider_unconfigured" && block !== "margin_below_warning"
  );
}

export function decideVideoAccess(input: {
  userId: string;
  routeEnabled: boolean;
  modelFound: boolean;
  modelEnabled: boolean;
  modelVisible: boolean;
  variantEnabled: boolean;
  profitAllowsSale: boolean;
  upstreamConfigured: boolean;
  protocolConfirmed: boolean;
  smokePassed: boolean;
  billingClear: boolean;
  testUserIds: string[];
}): VideoAccessDecision {
  if (!input.routeEnabled) return { allowed: false, mode: "denied", code: "route_disabled" };
  const callable = input.modelFound && input.variantEnabled && input.profitAllowsSale && input.upstreamConfigured && input.protocolConfirmed;
  if (!callable) return { allowed: false, mode: "denied", code: "variant_not_found" };
  const publicReady = input.modelEnabled && input.modelVisible && input.smokePassed && input.billingClear;
  if (publicReady) return { allowed: true, mode: "public", code: "ok" };
  if (input.testUserIds.includes(input.userId)) return { allowed: true, mode: "canary", code: "ok" };
  return { allowed: false, mode: "denied", code: "variant_not_found" };
}
