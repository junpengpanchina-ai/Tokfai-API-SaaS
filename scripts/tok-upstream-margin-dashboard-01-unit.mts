/**
 * TOK-UPSTREAM-MARGIN-DASHBOARD-01
 * In-memory only. Does not connect to Supabase or GRSAI.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  buildMarginDashboard,
  componentMargin,
  costKindForModel,
  purchaseTotalCostRmb,
  quoteModel,
  saveCostVersion,
  savePurchase,
  selectEffectiveCost,
  chatRetailRmbPerMillion,
  imageRetailRmbPerGeneration,
  unitCreditCostRmb,
  weightedAverageUnitCost,
  type CostVersion,
  type MarginAuditEvent,
  type MarginRepo,
  type PurchaseBatch,
  type RetailRow,
} from "../apps/dmit-api/src/margin/upstreamMargin.ts";

function memory() {
  const purchases: PurchaseBatch[] = [];
  const costs: CostVersion[] = [];
  const audits: MarginAuditEvent[] = [];
  const types = new Map<string, string | null>([
    ["gpt-test", "chat"],
    ["nano-test", "image"],
    ["video-test", "video"],
    ["misc-test", "other"],
    ["unknown-test", "unknown"],
  ]);
  const repo: MarginRepo = {
    async findPurchase(actorId, idempotencyKey) {
      return (
        purchases.find(
          (row) => row.created_by === actorId && row.idempotency_key === idempotencyKey
        ) ?? null
      );
    },
    async insertPurchase(batch) {
      purchases.push(batch);
      return batch;
    },
    async listPurchases() {
      return purchases;
    },
    async findCost(actorId, idempotencyKey) {
      return (
        costs.find((row) => row.created_by === actorId && row.idempotency_key === idempotencyKey) ??
        null
      );
    },
    async insertCost(row) {
      costs.push(row);
      return row;
    },
    async listCosts() {
      return costs;
    },
    async listRetail() {
      return [];
    },
    async getModelType(modelId) {
      return types.has(modelId) ? types.get(modelId) : undefined;
    },
  };
  return {
    repo,
    purchases,
    costs,
    audits,
    audit: {
      async record(event: MarginAuditEvent) {
        audits.push(event);
        return { ok: true as const };
      },
    },
  };
}

const actor = { userId: "admin-1", email: "ops@example.com" };

assert.equal(purchaseTotalCostRmb({ paid_rmb: 50, payment_fee_rmb: 5, fx_loss_rmb: 1 }), 56);
assert.equal(unitCreditCostRmb(56, 200), 0.28);
assert.equal(
  weightedAverageUnitCost([
    { total_cost_rmb: 100, upstream_credits: 1000 },
    { total_cost_rmb: 56, upstream_credits: 200 },
  ]),
  0.13
);
assert.equal(weightedAverageUnitCost([]), null);

assert.equal(chatRetailRmbPerMillion(0.9), 0.9);
assert.equal(chatRetailRmbPerMillion(4.5), 4.5);
assert.equal(chatRetailRmbPerMillion(0.05), 0.05);
assert.equal(chatRetailRmbPerMillion(45000), 45000);
assert.equal(imageRetailRmbPerGeneration(1400), 0.14);
assert.equal(imageRetailRmbPerGeneration(0), 0);
assert.equal(chatRetailRmbPerMillion(null), null);
assert.equal(imageRetailRmbPerGeneration(null), null);

const chatRetail: RetailRow = {
  model_id: "gpt-test",
  display_name: "GPT",
  model_type: "chat",
  input_credits_per_million_tokens: 0.9,
  output_credits_per_million_tokens: 4.5,
  image_credits_per_generation: null,
  cached_input_rmb_per_million_tokens: 0.05,
};
const chatCost: CostVersion = {
  id: "cost-chat",
  model_id: "gpt-test",
  cost_kind: "chat",
  input_rmb_per_million: 0.4,
  output_rmb_per_million: 2,
  cached_rmb_per_million: 0.02,
  image_rmb_per_generation: null,
  video_variant_key: null,
  video_unit: null,
  video_rmb_per_unit: null,
  effective_from: "2026-01-01T00:00:00.000Z",
  source: "manual",
  created_by: "admin-1",
  created_at: "2026-01-01T00:00:00.000Z",
  idempotency_key: "cost-1",
};
const chatQuote = quoteModel(chatRetail, chatCost);
assert.equal(chatQuote.components.find((row) => row.key === "input")?.retail_rmb, 0.9);
assert.equal(chatQuote.components.find((row) => row.key === "output")?.retail_rmb, 4.5);
assert.equal(chatQuote.components.find((row) => row.key === "cached")?.retail_rmb, 0.05);
assert.equal(chatQuote.components.find((row) => row.key === "input")?.margin_rmb, 0.5);
assert.equal(chatQuote.components.find((row) => row.key === "output")?.margin_rmb, 2.5);
assert.equal(chatQuote.components.find((row) => row.key === "cached")?.margin_rmb, 0.03);
assert.equal(chatQuote.components.find((row) => row.key === "cached")?.margin_rate, 0.6);

const cachedMissingRetail = quoteModel(
  { ...chatRetail, cached_input_rmb_per_million_tokens: null },
  { ...chatCost, cached_rmb_per_million: 0.02 }
);
assert.equal(
  cachedMissingRetail.components.find((row) => row.key === "cached")?.price_missing,
  true
);
assert.equal(
  cachedMissingRetail.components.find((row) => row.key === "cached")?.margin_rmb,
  null
);

const imageQuote = quoteModel(
  {
    model_id: "nano-test",
    display_name: "Nano",
    model_type: "image",
    input_credits_per_million_tokens: 9000,
    output_credits_per_million_tokens: 9000,
    image_credits_per_generation: 1400,
  },
  {
    ...chatCost,
    id: "cost-image",
    model_id: "nano-test",
    cost_kind: "image",
    input_rmb_per_million: null,
    output_rmb_per_million: null,
    cached_rmb_per_million: null,
    image_rmb_per_generation: 0.05,
  }
);
assert.equal(imageQuote.components.length, 1);
assert.equal(imageQuote.components[0]?.retail_rmb, 0.14);
assert.equal(imageQuote.components[0]?.margin_rmb, 0.09);
assert.equal(imageQuote.components[0]?.unit, "rmb_per_generation");

const mixed = componentMargin({
  key: "video",
  unit: "rmb_per_second",
  retailUnit: "rmb_per_second",
  costUnit: "rmb_per_request",
  retailRmb: 0.2,
  costRmb: 0.1,
});
assert.equal(mixed.unit_mismatch, true);
assert.equal(mixed.margin_rmb, null);

const videoQuote = quoteModel(
  {
    model_id: "video-test",
    display_name: "Video",
    model_type: "video",
    input_credits_per_million_tokens: 9000,
    output_credits_per_million_tokens: null,
    image_credits_per_generation: 1400,
  },
  {
    ...chatCost,
    id: "cost-video",
    model_id: "video-test",
    cost_kind: "video",
    input_rmb_per_million: null,
    output_rmb_per_million: null,
    cached_rmb_per_million: null,
    video_variant_key: "480p",
    video_unit: "per_second",
    video_rmb_per_unit: 0.03,
  }
);
assert.equal(videoQuote.components[0]?.retail_rmb, null);
assert.equal(videoQuote.components[0]?.price_missing, true);
assert.equal(videoQuote.components[0]?.cost_rmb, 0.03);
assert.equal(videoQuote.components[0]?.unit, "rmb_per_second");
assert.equal(videoQuote.components[0]?.margin_rmb, null);
assert.equal(videoQuote.components[0]?.unit_mismatch, false);

const videoMatched = quoteModel(
  {
    model_id: "video-test",
    display_name: "Video",
    model_type: "video",
    input_credits_per_million_tokens: 4.5,
    output_credits_per_million_tokens: 4.5,
    image_credits_per_generation: 1400,
    video_sale_rmb: 0.2,
    video_sale_unit: "per_second",
  },
  {
    ...chatCost,
    id: "cost-video-match",
    model_id: "video-test",
    cost_kind: "video",
    input_rmb_per_million: null,
    output_rmb_per_million: null,
    cached_rmb_per_million: null,
    video_variant_key: "480p",
    video_unit: "per_second",
    video_rmb_per_unit: 0.05,
  }
);
assert.equal(videoMatched.components[0]?.retail_rmb, 0.2);
assert.equal(videoMatched.components[0]?.margin_rmb, 0.15);
assert.equal(videoMatched.components[0]?.unit, "rmb_per_second");

const videoMixed = quoteModel(
  {
    model_id: "video-test",
    display_name: "Video",
    model_type: "video",
    input_credits_per_million_tokens: null,
    output_credits_per_million_tokens: null,
    image_credits_per_generation: null,
    video_sale_rmb: 1,
    video_sale_unit: "per_request",
  },
  {
    ...chatCost,
    id: "cost-video-mix",
    model_id: "video-test",
    cost_kind: "video",
    input_rmb_per_million: null,
    output_rmb_per_million: null,
    cached_rmb_per_million: null,
    video_variant_key: "480p",
    video_unit: "per_second",
    video_rmb_per_unit: 0.05,
  }
);
assert.equal(videoMixed.components[0]?.unit_mismatch, true);
assert.equal(videoMixed.components[0]?.margin_rmb, null);

const zeroPrice = quoteModel(
  {
    model_id: "nano-test",
    display_name: "Nano",
    model_type: "image",
    input_credits_per_million_tokens: null,
    output_credits_per_million_tokens: null,
    image_credits_per_generation: 0,
  },
  {
    ...chatCost,
    model_id: "nano-test",
    cost_kind: "image",
    input_rmb_per_million: null,
    output_rmb_per_million: null,
    cached_rmb_per_million: null,
    image_rmb_per_generation: 0.1,
  }
);
assert.equal(zeroPrice.components[0]?.zero_price, true);
assert.equal(zeroPrice.components[0]?.margin_rmb, -0.1);
assert.equal(zeroPrice.components[0]?.margin_rate, null);
assert.equal(zeroPrice.components[0]?.negative, true);

const pending = quoteModel(chatRetail, null);
assert.equal(pending.components.every((row) => row.cost_pending), true);
assert.equal(pending.components.every((row) => row.margin_rmb == null), true);

const negative = quoteModel(chatRetail, {
  ...chatCost,
  input_rmb_per_million: 1.2,
});
assert.equal(negative.components.find((row) => row.key === "input")?.negative, true);

for (const modelType of ["other", "unknown", null, "audio"]) {
  assert.equal(costKindForModel(modelType, "chat"), "model_type_unclassified");
  const unclassified = quoteModel(
    {
      model_id: "misc-test",
      display_name: "Misc",
      model_type: modelType,
      input_credits_per_million_tokens: 0.9,
      output_credits_per_million_tokens: 4.5,
      image_credits_per_generation: 1400,
      cached_input_rmb_per_million_tokens: 0.05,
    },
    chatCost
  );
  assert.equal(unclassified.family, "unclassified");
  assert.equal(unclassified.components.length, 0);
  assert.equal(unclassified.unclassified, true);
}

const future = selectEffectiveCost(
  [
    { ...chatCost, id: "old", effective_from: "2026-01-01T00:00:00.000Z" },
    { ...chatCost, id: "new", effective_from: "2026-06-01T00:00:00.000Z" },
    { ...chatCost, id: "later", effective_from: "2027-01-01T00:00:00.000Z" },
  ],
  "gpt-test",
  new Date("2026-07-01T00:00:00.000Z")
);
assert.equal(future?.id, "new");

const scopedVideoCosts: CostVersion[] = [
  { ...chatCost, id: "480-current", model_id: "video-test", cost_kind: "video", input_rmb_per_million: null, output_rmb_per_million: null, cached_rmb_per_million: null, video_variant_key: "480p", video_unit: "per_second", video_rmb_per_unit: 0.05, effective_from: "2026-06-01T00:00:00.000Z" },
  { ...chatCost, id: "1080-current", model_id: "video-test", cost_kind: "video", input_rmb_per_million: null, output_rmb_per_million: null, cached_rmb_per_million: null, video_variant_key: "1080p", video_unit: "per_second", video_rmb_per_unit: 0.15, effective_from: "2026-06-01T00:00:00.000Z" },
  { ...chatCost, id: "480-future", model_id: "video-test", cost_kind: "video", input_rmb_per_million: null, output_rmb_per_million: null, cached_rmb_per_million: null, video_variant_key: "480p", video_unit: "per_second", video_rmb_per_unit: 0.01, effective_from: "2027-01-01T00:00:00.000Z" },
];
assert.equal(selectEffectiveCost(scopedVideoCosts, "video-test", new Date("2026-07-01T00:00:00.000Z"), "480p")?.id, "480-current");
assert.equal(selectEffectiveCost(scopedVideoCosts, "video-test", new Date("2026-07-01T00:00:00.000Z"), "1080p")?.id, "1080-current");

const store = memory();
const first = await savePurchase({
  input: {
    paid_rmb: 50,
    payment_fee_rmb: 5,
    fx_loss_rmb: 1,
    upstream_credits: 200,
    purchased_at: "2026-02-01T00:00:00.000Z",
    voucher_ref: "INV-100",
    note: "first batch",
  },
  actor,
  idempotencyKey: "purchase-1",
  id: "batch-1",
  now: "2026-02-01T00:00:00.000Z",
  repo: store.repo,
  audit: store.audit,
});
const replay = await savePurchase({
  input: {
    paid_rmb: 999,
    upstream_credits: 1,
    purchased_at: "2026-02-01T00:00:00.000Z",
  },
  actor,
  idempotencyKey: "purchase-1",
  id: "batch-2",
  now: "2026-02-02T00:00:00.000Z",
  repo: store.repo,
  audit: store.audit,
});
assert.equal(first.ok, true);
assert.equal(replay.ok && replay.replayed, true);
assert.equal(store.purchases.length, 1);
assert.equal(store.purchases[0]?.total_cost_rmb, 56);
assert.equal(store.audits.length, 1);
assert.equal(store.audits[0]?.action, "margin.purchase.create");
assert.equal(JSON.stringify(store.audits[0]).includes("api_key"), false);
assert.equal(JSON.stringify(store.audits[0]).includes("voucher body"), false);

const denied = await savePurchase({
  input: {
    paid_rmb: 10,
    upstream_credits: 10,
    purchased_at: "2026-02-01T00:00:00.000Z",
  },
  actor: { userId: " ", email: null },
  idempotencyKey: "purchase-denied",
  id: "batch-denied",
  now: "2026-02-01T00:00:00.000Z",
  repo: store.repo,
  audit: store.audit,
});
assert.equal(denied.ok, false);
if (!denied.ok) assert.equal(denied.error, "admin_required");
assert.equal(store.purchases.length, 1);
assert.equal(store.audits.length, 1);

const rejectedOther = await saveCostVersion({
  input: {
    model_id: "misc-test",
    cost_kind: "chat",
    input_rmb_per_million: 0.1,
    effective_from: "2026-01-01T00:00:00.000Z",
    source: "manual",
  },
  actor,
  idempotencyKey: "cost-other",
  id: "cost-other",
  now: "2026-01-01T00:00:00.000Z",
  repo: store.repo,
  audit: store.audit,
});
assert.equal(rejectedOther.ok, false);
if (!rejectedOther.ok) assert.equal(rejectedOther.error, "model_type_unclassified");
assert.equal(store.costs.length, 0);

const savedCost = await saveCostVersion({
  input: {
    model_id: "gpt-test",
    cost_kind: "chat",
    input_rmb_per_million: 0.4,
    output_rmb_per_million: 2,
    cached_rmb_per_million: 0.02,
    effective_from: "2026-01-01T00:00:00.000Z",
    source: "invoice",
  },
  actor,
  idempotencyKey: "cost-chat",
  id: "cost-chat-1",
  now: "2026-01-02T00:00:00.000Z",
  repo: store.repo,
  audit: store.audit,
});
assert.equal(savedCost.ok, true);
assert.equal(store.audits.at(-1)?.action, "margin.cost.create");
assert.equal(store.audits.at(-1)?.requestPayload.created_by, undefined);

await savePurchase({
  input: {
    paid_rmb: 100,
    payment_fee_rmb: 0,
    fx_loss_rmb: 0,
    upstream_credits: 1000,
    purchased_at: "2026-01-15T00:00:00.000Z",
  },
  actor,
  idempotencyKey: "purchase-2",
  id: "batch-old",
  now: "2026-01-15T00:00:00.000Z",
  repo: store.repo,
  audit: store.audit,
});

const dashboard = buildMarginDashboard(
  store.purchases,
  [
    chatRetail,
    {
      model_id: "nano-test",
      display_name: "Nano",
      model_type: "image",
      input_credits_per_million_tokens: null,
      output_credits_per_million_tokens: null,
      image_credits_per_generation: 0,
    },
    {
      model_id: "misc-test",
      display_name: "Misc",
      model_type: "other",
      input_credits_per_million_tokens: 0.9,
      output_credits_per_million_tokens: 4.5,
      image_credits_per_generation: null,
    },
  ],
  store.costs,
  new Date("2026-03-01T00:00:00.000Z")
);
assert.equal(dashboard.summary.cumulative_purchase_rmb, 156);
assert.equal(dashboard.summary.weighted_unit_cost_rmb, 0.13);
assert.equal(dashboard.summary.revenue_rmb, null);
assert.equal(dashboard.summary.economics_scope, "unit");
assert.equal(dashboard.summary.models_with_cost, 1);
assert.equal(dashboard.summary.models_cost_pending, 2);
assert.equal(dashboard.quotes.find((row) => row.model_id === "misc-test")?.family, "unclassified");

const adminSource = readFileSync("apps/dmit-api/src/routes/admin.ts", "utf8");
const guardAt = adminSource.indexOf('protectedAdminRoutes.use("*", requireAdminV1)');
const marginAt = adminSource.indexOf('protectedAdminRoutes.get("/margin"');
const mountAt = adminSource.lastIndexOf('adminRoutes.route("/", protectedAdminRoutes)');
assert.ok(guardAt >= 0 && marginAt > guardAt && marginAt < mountAt);
assert.equal(adminSource.slice(0, guardAt).includes('"/margin"'), false);

const marginRoute = readFileSync("apps/dmit-api/src/routes/adminMargin.ts", "utf8");
assert.equal(marginRoute.includes("recordAdminAuditLog"), true);
assert.equal(marginRoute.includes("GRSAI_API_KEY"), false);
assert.equal(marginRoute.includes("SERVICE_ROLE"), false);

const marginMath = readFileSync("apps/dmit-api/src/margin/upstreamMargin.ts", "utf8");
assert.equal(marginMath.includes("priceCreditsFor"), false);
assert.equal(marginMath.includes("storedCreditsToRetailRmb"), false);
assert.equal(marginMath.includes("asComputeCredits"), false);
assert.equal(marginMath.includes("value < 1"), false);
assert.equal(marginMath.includes("value >= 1"), false);
assert.equal(marginMath.includes("credit_orders"), false);
assert.equal(marginMath.includes("executeChatCompletion"), false);

const webPage = readFileSync("apps/web/app/admin/margin/page.tsx", "utf8");
assert.equal(webPage.includes("SERVICE_ROLE"), false);
assert.equal(webPage.includes("GRSAI_API_KEY"), false);

const migration = readFileSync("supabase/migrations/0044_upstream_margin_dashboard.sql", "utf8");
assert.equal(migration.includes("0043_chat_cached_rmb_per_million"), false);
assert.equal(migration.includes("upstream_purchase_batches"), true);
assert.equal(migration.includes("model_cost_versions"), true);
assert.equal(migration.includes("video_variant_key"), true);
assert.equal(migration.includes("model_cost_versions_video_variant_effective_idx"), true);

console.log("TOK_UPSTREAM_MARGIN_DASHBOARD_01_UNIT_PASS");
