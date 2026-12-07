/**
 * Tokfai retail conversion. ¥1 = 10,000 compute points.
 * Callers pass an amount already denominated in RMB. This function does not
 * inspect the magnitude to guess whether the input is yuan or points.
 */

export class InvalidRmbAmountError extends Error {
  readonly amount: number;

  constructor(amount: number) {
    super("RMB amount must be a finite number greater than or equal to 0.");
    this.name = "InvalidRmbAmountError";
    this.amount = amount;
  }
}

export function rmbToComputePoints(amountRmb: number): number {
  if (!Number.isFinite(amountRmb) || amountRmb < 0) {
    throw new InvalidRmbAmountError(amountRmb);
  }
  if (amountRmb === 0) return 0;
  return Math.max(1, Math.ceil(amountRmb * 10_000));
}

export type ChatRmbRates = {
  inputRmbPerMillion: number;
  outputRmbPerMillion: number;
  cachedRmbPerMillion: number;
};

export type ChatRmbBreakdown = {
  inputRmb: number;
  outputRmb: number;
  cachedRmb: number;
  totalRmb: number;
};

export function splitPromptAndCachedTokens(
  promptTokens: number,
  cachedTokens: number
): { inputTokens: number; cachedTokens: number } {
  const prompt = nonNegative(promptTokens);
  const cached = nonNegative(cachedTokens);
  return {
    inputTokens: Math.max(0, prompt - cached),
    cachedTokens: cached,
  };
}

function nonNegative(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}

/** RMB for one token class. Rate is RMB per 1,000,000 tokens. */
export function tokenClassRmb(tokens: number, rmbPerMillion: number): number {
  return (nonNegative(tokens) / 1_000_000) * nonNegative(rmbPerMillion);
}

export function chatUsageRmb(args: ChatRmbRates & {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}): ChatRmbBreakdown {
  const inputRmb = tokenClassRmb(args.inputTokens, args.inputRmbPerMillion);
  const outputRmb = tokenClassRmb(args.outputTokens, args.outputRmbPerMillion);
  const cachedRmb = tokenClassRmb(args.cachedTokens, args.cachedRmbPerMillion);
  return {
    inputRmb,
    outputRmb,
    cachedRmb,
    totalRmb: inputRmb + outputRmb + cachedRmb,
  };
}

export function quoteChatComputePoints(args: ChatRmbRates & {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  markupRatio?: number;
}): number {
  const markup =
    args.markupRatio != null && Number.isFinite(args.markupRatio) && args.markupRatio > 0
      ? args.markupRatio
      : 1;
  const { totalRmb } = chatUsageRmb(args);
  return rmbToComputePoints(totalRmb * markup);
}

/** Image prices are already fixed compute points. Do not convert RMB. */
export function imageFixedChargePoints(
  storedCredits: number,
  markupRatio = 1
): number {
  if (!Number.isFinite(storedCredits) || storedCredits <= 0) return 0;
  const markup =
    Number.isFinite(markupRatio) && markupRatio > 0 ? markupRatio : 1;
  return storedCredits * markup;
}

export const IMAGE_FAILURE_CHARGE_POINTS = 0;
export const CHAT_FAILURE_CHARGE_POINTS = 0;

export const VIDEO_BILLING_NOT_AVAILABLE_CODE = "video_billing_not_available";

export function isVideoBlockedFromSettlement(args: {
  billingType?: string | null;
  modelType?: string | null;
}): boolean {
  return args.billingType === "video" || args.modelType === "video";
}
