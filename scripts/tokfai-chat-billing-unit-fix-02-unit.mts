/**
 * TOKFAI-CHAT-BILLING-UNIT-FIX-02
 * In-memory only. Does not connect to production Supabase.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.SUPABASE_URL ??= "https://example.supabase.co";
process.env.SUPABASE_JWT_SECRET ??= "x".repeat(32);
process.env.TOKEN_PEPPER ??= "y".repeat(40);
process.env.GRSAI_API_KEY ??= "grsai-test-key";
process.env.STRIPE_WEBHOOK_SECRET ??= "whsec_test_secret";

const { priceChatCreditsFromConfig, priceImageCreditsFromConfig } = await import(
  "../apps/dmit-api/src/catalog/modelPricing.ts"
);
type ModelPricingConfig = import("../apps/dmit-api/src/catalog/modelPricing.ts").ModelPricingConfig;
import {
  CHAT_FAILURE_CHARGE_POINTS,
  IMAGE_FAILURE_CHARGE_POINTS,
  InvalidRmbAmountError,
  chatUsageRmb,
  imageFixedChargePoints,
  isVideoBlockedFromSettlement,
  quoteChatComputePoints,
  rmbToComputePoints,
  splitPromptAndCachedTokens,
  VIDEO_BILLING_NOT_AVAILABLE_CODE,
} from "../apps/dmit-api/src/lib/computePoints.ts";

const rates = {
  inputRmbPerMillion: 0.9,
  outputRmbPerMillion: 4.5,
  cachedRmbPerMillion: 0.05,
};

const chatConfig: ModelPricingConfig = {
  modelId: "gpt-6.2-sol",
  billingType: "chat",
  inputCreditsPerMillionTokens: 0.9,
  outputCreditsPerMillionTokens: 4.5,
  cachedRmbPerMillionTokens: 0.05,
  imageCreditsPerGeneration: 0,
  markupRatio: 1,
  enabled: true,
  visible: true,
};

assert.equal(
  quoteChatComputePoints({ ...rates, inputTokens: 1_000_000, outputTokens: 0, cachedTokens: 0 }),
  9000
);
assert.equal(
  priceChatCreditsFromConfig(chatConfig, 1_000_000, 0, 0),
  9000
);
assert.equal(
  quoteChatComputePoints({ ...rates, inputTokens: 0, outputTokens: 1_000_000, cachedTokens: 0 }),
  45000
);
assert.equal(
  priceChatCreditsFromConfig(chatConfig, 0, 1_000_000, 0),
  45000
);
assert.equal(
  quoteChatComputePoints({ ...rates, inputTokens: 0, outputTokens: 0, cachedTokens: 1_000_000 }),
  500
);
assert.equal(
  priceChatCreditsFromConfig(chatConfig, 0, 0, 1_000_000),
  500
);

const mixed = chatUsageRmb({
  ...rates,
  inputTokens: 1_000_000,
  outputTokens: 1_000_000,
  cachedTokens: 1_000_000,
});
assert.equal(mixed.inputRmb, 0.9);
assert.equal(mixed.outputRmb, 4.5);
assert.equal(mixed.cachedRmb, 0.05);
assert.equal(mixed.totalRmb, 5.45);
assert.equal(rmbToComputePoints(mixed.totalRmb), 54500);

assert.equal(rmbToComputePoints(0.000938), 10);
assert.equal(rmbToComputePoints(0.570597), 5706);
assert.equal(rmbToComputePoints(0), 0);
assert.throws(() => rmbToComputePoints(-1), InvalidRmbAmountError);
assert.throws(() => rmbToComputePoints(Number.NaN), InvalidRmbAmountError);
assert.throws(() => rmbToComputePoints(Number.POSITIVE_INFINITY), InvalidRmbAmountError);

assert.equal(CHAT_FAILURE_CHARGE_POINTS, 0);
assert.equal(IMAGE_FAILURE_CHARGE_POINTS, 0);

const included = splitPromptAndCachedTokens(1_000_000, 1_000_000);
assert.equal(included.inputTokens, 0);
assert.equal(included.cachedTokens, 1_000_000);
assert.equal(
  quoteChatComputePoints({
    ...rates,
    inputTokens: included.inputTokens,
    outputTokens: 0,
    cachedTokens: included.cachedTokens,
  }),
  500
);

const imageConfig: ModelPricingConfig = {
  ...chatConfig,
  modelId: "nano-banana",
  billingType: "image",
  inputCreditsPerMillionTokens: 0,
  outputCreditsPerMillionTokens: 0,
  cachedRmbPerMillionTokens: 0,
  imageCreditsPerGeneration: 1400,
};
assert.equal(priceImageCreditsFromConfig(imageConfig), 1400);
assert.equal(imageFixedChargePoints(1400), 1400);
assert.equal(imageFixedChargePoints(0.14), 0.14);
assert.equal(IMAGE_FAILURE_CHARGE_POINTS, 0);

assert.equal(
  isVideoBlockedFromSettlement({ billingType: "video", modelType: "chat" }),
  true
);
assert.equal(
  isVideoBlockedFromSettlement({ billingType: "image", modelType: "video" }),
  true
);
assert.equal(
  isVideoBlockedFromSettlement({ billingType: "chat", modelType: "chat" }),
  false
);
assert.equal(VIDEO_BILLING_NOT_AVAILABLE_CODE, "video_billing_not_available");

const pricingSource = readFileSync(
  new URL("../apps/dmit-api/src/catalog/modelPricing.ts", import.meta.url),
  "utf8"
);
assert.equal(pricingSource.includes("asComputeCredits"), false);
assert.equal(pricingSource.includes("value < 1"), false);
const imageFn = pricingSource.slice(
  pricingSource.indexOf("export function priceImageCreditsFromConfig"),
  pricingSource.indexOf("/** Chat token points")
);
assert.equal(imageFn.includes("rmbToComputePoints"), false);
assert.equal(imageFn.includes("10000"), false);
assert.equal(imageFn.includes("10_000"), false);

const imagePoints = readFileSync(
  new URL("../apps/dmit-api/src/lib/computePoints.ts", import.meta.url),
  "utf8"
);
const imageFixed = imagePoints.slice(
  imagePoints.indexOf("export function imageFixedChargePoints"),
  imagePoints.indexOf("export const IMAGE_FAILURE_CHARGE_POINTS")
);
assert.equal(imageFixed.includes("rmbToComputePoints"), false);
assert.equal(imageFixed.includes("10_000"), false);

const worker = readFileSync(
  new URL("../apps/dmit-api/src/images/worker.ts", import.meta.url),
  "utf8"
);
assert.ok(worker.includes("Charge only after Tokfai URL verified"));
assert.ok(worker.includes("creditsCharged: 0"));

const debitSql = readFileSync(
  new URL("../supabase/migrations/0003_record_usage_and_debit.sql", import.meta.url),
  "utf8"
);
assert.ok(debitSql.includes("v_new_balance := v_balance - p_credits_charged"));
assert.ok(debitSql.includes("-p_credits_charged"));
assert.ok(debitSql.includes("p_credits_charged,"));

const chatSource = readFileSync(
  new URL("../apps/dmit-api/src/lib/executeChatCompletion.ts", import.meta.url),
  "utf8"
);
assert.ok(chatSource.includes("credits_charged: creditsCharged"));
assert.ok(chatSource.includes("VIDEO_BILLING_NOT_AVAILABLE_CODE"));
assert.ok(chatSource.includes("splitPromptAndCachedTokens"));
assert.equal(chatSource.includes("video_billing_not_available"), true);

const catalog = readFileSync(
  new URL("../apps/web/lib/model-catalog.ts", import.meta.url),
  "utf8"
);
assert.ok(catalog.includes("export const VIDEO_MODELS"));
assert.ok(catalog.includes("export const DASHBOARD_CATALOG_MODELS"));

console.log("TOKFAI_CHAT_BILLING_UNIT_FIX_02_PASS");
console.log(JSON.stringify({
  input_1m: 9000,
  output_1m: 45000,
  cached_1m: 500,
  rmb_0_000938: 10,
  rmb_0_570597: 5706,
  failure: 0,
  nano_banana: 1400,
}));
