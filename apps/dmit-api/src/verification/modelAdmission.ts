/**
 * New-model admission gates. Counts cumulative calls, not required successes.
 * Does not price Chat or Image usage and does not write a ledger.
 * Margin inputs are supplied by the caller.
 */

export const HARD_GROSS_MARGIN = 0.3;
export const WARN_GROSS_MARGIN = 0.35;
export const ADMISSION_SAMPLE_SIZES = [1, 10, 100, 1000] as const;
export const PUBLIC_SUCCESS_RATE = 0.98;
export const SCALED_SUCCESS_RATE = 0.99;
export const GRAYSCALE_CONCURRENCY = 1;
export const PUBLIC_CONCURRENCY = 2;
export const SCALED_CONCURRENCY = 10;

export type AdmissionStage =
  | "unverified"
  | "verified_1"
  | "verified_10"
  | "verified_100"
  | "verified_1000";

export type AdmissionReason =
  | "margin_missing"
  | "margin_below_hard_floor"
  | "margin_below_warning"
  | "ledger_mismatch"
  | "duplicate_charge"
  | "unexpected_refund"
  | "negative_margin"
  | "calls_below_public"
  | "success_rate_below_public"
  | "success_rate_below_scaled"
  | "grayscale_incomplete";

export type AdmissionCampaign = {
  modelId: string;
  successes: number;
  attempts: number;
  ledgerMismatches: number;
  duplicateCharges: number;
  unexpectedRefunds: number;
  negativeMarginOrders: number;
  backlog: number;
  marginRate: number | null;
};

export type AdmissionSample = {
  attempts?: number;
  successes?: number;
  ledgerMismatches?: number;
  duplicateCharges?: number;
  unexpectedRefunds?: number;
  negativeMarginOrders?: number;
  backlog?: number;
  marginRate?: number | null;
};

export type AdmissionConcurrency = 0 | 1 | 2 | 10;

export type AdmissionDecision = {
  stage: AdmissionStage;
  hardBlocked: boolean;
  warning: boolean;
  circuitOpen: boolean;
  ordersClosed: boolean;
  reasons: AdmissionReason[];
  internalVerified: boolean;
  grayscaleAllowed: boolean;
  publicEnabledAllowed: boolean;
  maxConcurrency: AdmissionConcurrency;
  successRate: number | null;
  hardGrossMargin: number;
  warnGrossMargin: number;
  countedBy: "calls";
};

function micros(rate: number): number {
  return Math.round(rate * 1_000_000);
}

function rateAtLeast(numerator: number, denominator: number, rate: number): boolean {
  if (denominator <= 0) return false;
  return numerator * 1_000_000 >= denominator * micros(rate);
}

export function stageForCampaign(campaign: AdmissionCampaign): AdmissionStage {
  if (campaign.attempts >= 1000) return "verified_1000";
  if (campaign.attempts >= 100) return "verified_100";
  if (campaign.attempts >= 10 && campaign.backlog === 0 && campaign.successes >= 1) return "verified_10";
  if (campaign.successes >= 1) return "verified_1";
  return "unverified";
}

export function evaluateAdmission(campaign: AdmissionCampaign): AdmissionDecision {
  const reasons: AdmissionReason[] = [];
  const margin = campaign.marginRate;
  const marginKnown = margin != null && Number.isFinite(margin);
  const negativeMargin =
    campaign.negativeMarginOrders > 0 || (marginKnown && micros(margin) < 0);
  if (!marginKnown) reasons.push("margin_missing");
  else if (micros(margin) < 0) reasons.push("negative_margin");
  else if (micros(margin) < micros(HARD_GROSS_MARGIN)) reasons.push("margin_below_hard_floor");
  else if (micros(margin) < micros(WARN_GROSS_MARGIN)) reasons.push("margin_below_warning");
  if (negativeMargin && !reasons.includes("negative_margin")) reasons.push("negative_margin");
  if (campaign.ledgerMismatches > 0) reasons.push("ledger_mismatch");
  if (campaign.duplicateCharges > 0) reasons.push("duplicate_charge");
  if (campaign.unexpectedRefunds > 0) reasons.push("unexpected_refund");

  const calls = campaign.attempts;
  const internalVerified = campaign.successes >= 1;
  const grayscaleComplete = calls >= 10 && campaign.backlog === 0 && internalVerified;
  if (calls >= 10 && campaign.backlog > 0) reasons.push("grayscale_incomplete");
  const publicRate = rateAtLeast(campaign.successes, calls, PUBLIC_SUCCESS_RATE);
  const scaledRate = rateAtLeast(campaign.successes, calls, SCALED_SUCCESS_RATE);
  const saleMargin = marginKnown && micros(margin) >= micros(HARD_GROSS_MARGIN) && !negativeMargin;
  const accountsClean =
    campaign.ledgerMismatches === 0 &&
    campaign.duplicateCharges === 0 &&
    campaign.unexpectedRefunds === 0;
  if (calls < 100) reasons.push("calls_below_public");
  else if (!publicRate) reasons.push("success_rate_below_public");
  if (calls >= 1000 && !scaledRate) reasons.push("success_rate_below_scaled");

  const ordersClosed =
    campaign.ledgerMismatches > 0 ||
    campaign.duplicateCharges > 0 ||
    campaign.unexpectedRefunds > 0 ||
    negativeMargin;
  const publicEnabledAllowed =
    !ordersClosed &&
    calls >= 100 &&
    publicRate &&
    accountsClean &&
    saleMargin &&
    campaign.negativeMarginOrders === 0;
  const scaled =
    publicEnabledAllowed &&
    calls >= 1000 &&
    scaledRate &&
    campaign.negativeMarginOrders === 0;
  const grayscaleAllowed = !ordersClosed && grayscaleComplete && !publicEnabledAllowed;
  const maxConcurrency: AdmissionConcurrency = ordersClosed
    ? 0
    : scaled
      ? SCALED_CONCURRENCY
      : publicEnabledAllowed
        ? PUBLIC_CONCURRENCY
        : grayscaleAllowed
          ? GRAYSCALE_CONCURRENCY
          : 0;
  const warning = reasons.includes("margin_below_warning");
  return {
    stage: stageForCampaign(campaign),
    hardBlocked: !publicEnabledAllowed,
    warning,
    circuitOpen: ordersClosed,
    ordersClosed,
    reasons,
    internalVerified,
    grayscaleAllowed,
    publicEnabledAllowed,
    maxConcurrency,
    successRate: calls > 0 ? campaign.successes / calls : null,
    hardGrossMargin: HARD_GROSS_MARGIN,
    warnGrossMargin: WARN_GROSS_MARGIN,
    countedBy: "calls",
  };
}

export function applyAdmissionSample(campaign: AdmissionCampaign, sample: AdmissionSample): AdmissionCampaign {
  const nonNegative = (value: number | undefined, fallback: number) => {
    const next = value == null ? fallback : value;
    if (!Number.isInteger(next) || next < 0) throw new Error("invalid_sample");
    return next;
  };
  const margin = sample.marginRate === undefined ? campaign.marginRate : sample.marginRate;
  if (margin != null && !Number.isFinite(margin)) throw new Error("invalid_margin");
  return {
    modelId: campaign.modelId,
    attempts: campaign.attempts + nonNegative(sample.attempts, 0),
    successes: campaign.successes + nonNegative(sample.successes, 0),
    ledgerMismatches: campaign.ledgerMismatches + nonNegative(sample.ledgerMismatches, 0),
    duplicateCharges: campaign.duplicateCharges + nonNegative(sample.duplicateCharges, 0),
    unexpectedRefunds: campaign.unexpectedRefunds + nonNegative(sample.unexpectedRefunds, 0),
    negativeMarginOrders: campaign.negativeMarginOrders + nonNegative(sample.negativeMarginOrders, 0),
    backlog: sample.backlog == null ? campaign.backlog : nonNegative(sample.backlog, campaign.backlog),
    marginRate: margin,
  };
}

export function emptyCampaign(modelId: string): AdmissionCampaign {
  return {
    modelId,
    successes: 0,
    attempts: 0,
    ledgerMismatches: 0,
    duplicateCharges: 0,
    unexpectedRefunds: 0,
    negativeMarginOrders: 0,
    backlog: 0,
    marginRate: null,
  };
}

export function verificationPolicy() {
  return {
    object: "model.verification_policy" as const,
    hard_gross_margin: HARD_GROSS_MARGIN,
    warn_gross_margin: WARN_GROSS_MARGIN,
    stages: [...ADMISSION_SAMPLE_SIZES],
    counted_by: "calls" as const,
    public_success_rate: PUBLIC_SUCCESS_RATE,
    scaled_success_rate: SCALED_SUCCESS_RATE,
    concurrency: {
      grayscale: GRAYSCALE_CONCURRENCY,
      public: PUBLIC_CONCURRENCY,
      scaled: SCALED_CONCURRENCY,
    },
    circuits: ["ledger_mismatch", "duplicate_charge", "unexpected_refund", "negative_margin"],
    paid_generation: false,
  };
}
