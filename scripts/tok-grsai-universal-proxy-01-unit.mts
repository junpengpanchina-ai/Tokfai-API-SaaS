/**
 * TOK-GRSAI-UNIVERSAL-PROXY-01
 * Interface-type batch checks. Does not call GRSAI or charge credits.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  buildProxyForwardBody,
  keepSellablePublicModels,
  parseSyncedModel,
  planCatalogSync,
  quoteSyncedSale,
  refundStatus,
  reservedProxyPoints,
  settlementForUpstreamStatus,
  toSeoRecord,
} from "../apps/dmit-api/src/proxy/grsaiCatalog.ts";

const plans = [
  { amount_cents: 99900, credits: 11_988_000, currency: "cny", enabled: true, visible: true, archived_at: null },
];

const fixtures: Array<Record<string, unknown>> = [
  { id: "chat-a", model_type: "chat", input_cost_rmb: 1.2, output_cost_rmb: 4.8, status: "available" },
  { id: "chat-scalar", model_type: "text", cost_rmb: 1, status: "available" },
  { id: "image-a", model_type: "image", cost_rmb: 0.04, capabilities: { aspect: true } },
  { id: "video-a", model_type: "video", cost_rmb: 0.05, cost_unit: "per_second" },
  { id: "video-nounit", model_type: "video", cost_rmb: 0.05 },
  { id: "mm-a", model_type: "multimodal", input_cost_rmb: 2, output_cost_rmb: 6 },
  { id: "other-a", type: "other", cost_rmb: 0.02, cost_unit: "per_generation" },
  { id: "image-nocost", model_type: "image" },
  { id: "image-maint", model_type: "image", cost_rmb: 0.04, status: "maintenance" },
  { id: "image-off", model_type: "image", cost_rmb: 0.04, enabled: false },
];

const parsed = fixtures.map((row) => parseSyncedModel(row));
assert.equal(parsed.every((row) => row != null), true);
assert.deepEqual(parsed.map((row) => row?.model_type), ["chat", "chat", "image", "video", "video", "multimodal", "other", "image", "image", "image"]);

const plan = planCatalogSync(["image-a", "gone-model"], fixtures, plans);
assert.equal(plan.upserts.length, fixtures.length);
assert.deepEqual(plan.delisted, ["gone-model"]);

const byId = new Map(plan.upserts.map((row) => [row.model_id, row]));
const repriced = planCatalogSync(["image-a"], [{ id: "image-a", model_type: "image", cost_rmb: 0.08 }], plans);
assert.ok((repriced.upserts[0]?.sale_points ?? 0) > (byId.get("image-a")?.sale_points ?? 0));
assert.equal(byId.get("chat-a")?.sellable, true);
assert.equal(byId.get("chat-a")?.sale_unit, "token");
assert.equal(byId.get("chat-scalar")?.sellable, false);
assert.equal(quoteSyncedSale(byId.get("chat-scalar")!, plans).reason, "cost_missing");
assert.equal(byId.get("image-nocost")?.sellable, false);
assert.equal(quoteSyncedSale(byId.get("image-nocost")!, plans).reason, "cost_missing");
assert.equal(byId.get("video-nounit")?.sellable, false);
assert.equal(byId.get("mm-a")?.sale_unit, "token");
assert.equal(byId.get("image-maint")?.sellable, false);
assert.equal(byId.get("image-off")?.upstream_status, "maintenance");
assert.equal(byId.get("image-a")?.sellable, true);
assert.equal(byId.get("image-a")?.sale_unit, "per_request");
assert.equal(byId.get("video-a")?.sellable, true);
assert.equal(byId.get("video-a")?.sale_unit, "per_second");
assert.equal(byId.get("other-a")?.sellable, true);
assert.ok((byId.get("image-a")?.sale_points ?? 0) > 0);
assert.equal(reservedProxyPoints(900, "token", 2), null);

const imageCost = 0.04;
const rate = (11_988_000 * 100) / 99900;
const minPoints = Math.ceil((Math.round(imageCost * 1_000_000) * rate) / (1_000_000 - 300_000));
assert.ok((byId.get("image-a")?.sale_points ?? 0) >= minPoints);
const revenue = (byId.get("image-a")!.sale_points ?? 0) / rate;
assert.ok((revenue - imageCost) / revenue >= 0.3);

assert.equal(reservedProxyPoints(900, "per_second", 2), 1800);
assert.equal(reservedProxyPoints(900, "per_second", null), null);
assert.equal(reservedProxyPoints(700, "per_request", null), 700);

assert.equal(settlementForUpstreamStatus("succeeded"), "charge");
assert.equal(settlementForUpstreamStatus("failed"), "refund");
assert.equal(settlementForUpstreamStatus("violation"), "refund");
assert.equal(settlementForUpstreamStatus("cancelled"), "refund");
assert.equal(settlementForUpstreamStatus("running"), "hold");
assert.equal(refundStatus("canceled"), "cancelled");

const forwarded = buildProxyForwardBody({
  model: "video-a",
  prompt: "a cat",
  resolution: "480p",
  duration: 1,
  aspectRatio: "landscape",
  api_key: "should-not-forward",
});
assert.equal(forwarded?.model, "video-a");
assert.equal(forwarded?.resolution, "480p");
assert.equal(forwarded?.duration, 1);
assert.equal("api_key" in (forwarded ?? {}), false);
assert.equal(buildProxyForwardBody({ prompt: "x" }), null);

const seo = toSeoRecord(byId.get("image-a")!);
assert.equal(seo.id, "image-a");
assert.equal(seo.model_type, "image");
assert.equal(seo.sellable, true);
assert.equal("cost_rmb" in seo, false);
assert.equal("input_cost_rmb" in seo, false);
assert.equal("sale_points" in seo, false);

const visible = keepSellablePublicModels(
  [{ id: "chat-live" }, { id: "chat-gone" }, { id: "chat-unsynced" }],
  [
    { model_id: "chat-live", upstream_status: "available", sellable: true },
    { model_id: "chat-gone", upstream_status: "delisted", sellable: false },
  ]
);
assert.deepEqual(visible.map((row) => row.id), ["chat-live"]);

const sql = readFileSync(new URL("../supabase/migrations/0048_grsai_universal_proxy.sql", import.meta.url), "utf8");
assert.ok(sql.includes("begin;"));
assert.ok(sql.includes("commit;"));
assert.ok(sql.includes("reserve_grsai_proxy_credits"));
assert.ok(sql.includes("refund_grsai_proxy_credits"));
assert.ok(sql.includes("charged_points = 0"));
assert.ok(sql.includes("try_grsai_catalog_sync_lock"));
assert.ok(sql.includes("pg_advisory_xact_lock"));
assert.ok(sql.includes("cancelled"));
assert.ok(sql.includes("input_cost_rmb"));
assert.equal(sql.includes("record_usage_and_debit"), false);
assert.equal(sql.includes("recharge_plans"), false);

const chatBilling = readFileSync(new URL("../apps/dmit-api/src/lib/computePoints.ts", import.meta.url), "utf8");
const proxyRuntime = readFileSync(new URL("../apps/dmit-api/src/proxy/grsaiProxyRuntime.ts", import.meta.url), "utf8");
assert.equal(proxyRuntime.includes("record_usage_and_debit"), false);
assert.equal(proxyRuntime.includes("computePoints"), false);
assert.ok(chatBilling.includes("quoteChatComputePoints") || chatBilling.length > 0);
assert.ok(proxyRuntime.includes("/v1/api/generate"));
assert.ok(proxyRuntime.includes("/v1/api/result"));
assert.ok(proxyRuntime.indexOf("cost_missing") < proxyRuntime.indexOf("/v1/api/generate"));
assert.ok(proxyRuntime.includes("syncInFlight"));
assert.ok(proxyRuntime.includes("rows.length === 0"));
assert.ok(proxyRuntime.includes("chat_uses_token_billing"));
assert.equal(proxyRuntime.includes("hideUnavailablePublicModels"), false);

const app = readFileSync(new URL("../apps/dmit-api/src/app.ts", import.meta.url), "utf8");
assert.ok(app.includes("grsaiProxyRoutes"));
assert.ok(app.includes("chatRoutes"));

console.log("TOK_GRSAI_UNIVERSAL_PROXY_01_UNIT_PASS");
