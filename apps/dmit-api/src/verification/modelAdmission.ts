/**
 * New-model admission gates. Does not price Chat or Image usage and does not write a ledger.
 * Margin inputs are supplied by the caller. Sample size never implies a price.
 */

export const HARD_GROSS_MARGIN = 0.3;
export const WARN_GROSS_MARGIN = 0.35;
export const ADMISSION_SAMPLE_SIZES = [1, 10, 100, 1000] as const;
export const BACKLOG_CIRCUIT_LIMIT = 25;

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
  | "backlog"
  | "insufficient_samples";

export type AdmissionCampaign = {
  modelId: string;
  successes: number;
  attempts: number;
  ledgerMismatches: number;
  duplicateCharges: number;
  unexpectedRefunds: number;
  backlog: number;
  marginRate: number | null;
};

export type AdmissionSample = {
  attempts?: number;
  successes?: number;
  ledgerMismatches?: number;
  duplicateCharges?: number;
  unexpectedRefunds?: number;
  backlog?: number;
  marginRate?: number | null;
};

export type AdmissionDecision = {
  stage: AdmissionStage;
  hardBlocked: boolean;
  warning: boolean;
  circuitOpen: boolean;
  reasons: AdmissionReason[];
  publicEnabledAllowed: boolean;
  hardGrossMargin: number;
  warnGrossMargin: number;
  requiredSuccesses: 1000;
};

function micros(rate: number): number {
  return Math.round(rate * 1_000_000);
}

export function stageForSuccesses(successes: number): AdmissionStage {
  if (successes >= 1000) return "verified_1000";
  if (successes >= 100) return "verified_100";
  if (successes >= 10) return "verified_10";
  if (successes >= 1) return "verified_1";
  return "unverified";
}

export function evaluateAdmission(campaign: AdmissionCampaign): AdmissionDecision {
  const reasons: AdmissionReason[] = [];
  const margin = campaign.marginRate;
  if (margin == null || !Number.isFinite(margin)) {
    reasons.push("margin_missing");
  } else if (micros(margin) < micros(HARD_GROSS_MARGIN)) {
    reasons.push("margin_below_hard_floor");
  } else if (micros(margin) < micros(WARN_GROSS_MARGIN)) {
    reasons.push("margin_below_warning");
  }
  if (campaign.ledgerMismatches > 0) reasons.push("ledger_mismatch");
  if (campaign.duplicateCharges > 0) reasons.push("duplicate_charge");
  if (campaign.unexpectedRefunds > 0) reasons.push("unexpected_refund");
  if (campaign.backlog > BACKLOG_CIRCUIT_LIMIT) reasons.push("backlog");
  if (campaign.successes < 1000) reasons.push("insufficient_samples");

  const warning = reasons.includes("margin_below_warning");
  const hardReasons = reasons.filter((reason) => reason !== "margin_below_warning");
  const circuitOpen = hardReasons.some((reason) =>
    reason === "ledger_mismatch" ||
    reason === "duplicate_charge" ||
    reason === "unexpected_refund" ||
    reason === "backlog"
  );
  return {
    stage: stageForSuccesses(campaign.successes),
    hardBlocked: hardReasons.length > 0,
    warning,
    circuitOpen,
    reasons,
    publicEnabledAllowed: hardReasons.length === 0,
    hardGrossMargin: HARD_GROSS_MARGIN,
    warnGrossMargin: WARN_GROSS_MARGIN,
    requiredSuccesses: 1000,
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
    backlog_circuit_limit: BACKLOG_CIRCUIT_LIMIT,
    circuits: ["ledger_mismatch", "duplicate_charge", "unexpected_refund", "backlog"],
    paid_generation: false,
  };
}
