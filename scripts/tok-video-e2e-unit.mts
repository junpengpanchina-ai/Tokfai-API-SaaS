/**
 * TOK-VIDEO-END-TO-END-01
 * In-memory video billing. Does not call GRSAI or Supabase.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { isSellableVideoModel } from "../apps/dmit-api/src/video/videoCatalog.ts";
import {
  DEFAULT_VIDEO_TARGET_GROSS_MARGIN,
  VIDEO_WARN_GROSS_MARGIN,
  decideVideoAccess,
  evaluateVideoProfit,
  maxActivePointsPerRmb,
  minSafeSalePoints,
  profitMathAllows,
  selectVariantCost,
  suggestedSalePoints,
  type RechargePlanRateInput,
} from "../apps/dmit-api/src/video/videoProfit.ts";
import { buildGenerateBody, parsePoll, parseSubmit } from "../apps/dmit-api/src/video/videoGrsaiAdapter.ts";
import { reconcileVideoBatch } from "../apps/dmit-api/src/video/videoJobReconciler.ts";
import {
  applyPoll,
  chargedPointsForSuccess,
  publicCredits,
  reservePoints,
  type VideoAccount,
  type VideoJob,
  type VideoLedgerEntry,
  type VideoVariant,
} from "../apps/dmit-api/src/video/videoMachine.ts";
import { createVideoJob, creditsOf, reconcileOne, VideoFlowError, type VideoStore, type VideoUpstream } from "../apps/dmit-api/src/video/videoOrchestrator.ts";

function variant(overrides: Partial<VideoVariant> = {}): VideoVariant {
  return {
    id: "variant-480",
    model_id: "minimax-h3",
    variant_key: "480p",
    provider: "grsai",
    resolution: "480p",
    min_duration_seconds: 1,
    max_duration_seconds: 15,
    supports_text: true,
    supports_first_frame: true,
    supports_reference_image: true,
    supports_audio: true,
    sale_unit: "per_second",
    sale_points_per_unit: 500,
    enabled: true,
    model_type: "video",
    ...overrides,
  };
}

function account(balance = 100_000): VideoAccount {
  return { balance, ledger: [], usage: [] };
}

function memoryStore(): VideoStore & { jobs: Map<string, VideoJob> } {
  const jobs = new Map<string, VideoJob>();
  const chains = new Map<string, Promise<void>>();
  return {
    jobs,
    async findByIdempotency(userId, key) {
      return [...jobs.values()].find((job) => job.user_id === userId && job.idempotency_key === key) ?? null;
    },
    async insertReserved(job) {
      if ([...jobs.values()].some((row) => row.user_id === job.user_id && row.idempotency_key === job.idempotency_key)) {
        throw new Error("duplicate_reserve");
      }
      jobs.set(job.id, job);
      return job;
    },
    async save(job) {
      jobs.set(job.id, job);
      return job;
    },
    async listOpen() {
      return [...jobs.values()].filter((job) => job.status === "submitted" || job.status === "processing");
    },
    async get(id) {
      return jobs.get(id) ?? null;
    },
    async withLock(_id, run) {
      const previous = chains.get(_id) ?? Promise.resolve();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => gate);
      chains.set(_id, tail);
      await previous;
      try {
        return await run();
      } finally {
        release();
      }
    },
  };
}

function upstream(polls: Array<Record<string, unknown>>, submit: { id?: string; fail?: "definite" | "unknown" } = { id: "up-1" }): VideoUpstream {
  return {
    async submit() {
      if (submit.fail === "definite") throw Object.assign(new Error("rejected"), { definite: true });
      if (submit.fail === "unknown") throw Object.assign(new Error("timeout"), { definite: false });
      return { upstreamJobId: submit.id ?? "up-1", providerStatus: "running" };
    },
    async poll() {
      const next = polls.shift();
      if (!next) return { status: "running", progress: 10, resultUrl: null, durationSeconds: null, error: null };
      return parsePoll(next);
    },
  };
}

const now = new Date("2026-12-07T00:00:00.000Z");

async function create(store: ReturnType<typeof memoryStore>, acc: VideoAccount, spec = variant(), duration = 4, key = "idem-12345678", extra: Record<string, unknown> = {}) {
  return createVideoJob({
    userId: "user-1",
    apiKeyId: "key-1",
    idempotencyKey: key,
    variant: spec,
    requestId: `job-${key}`,
    model: "minimax-h3",
    prompt: "a glass of water",
    aspectRatio: "landscape",
    resolution: spec.resolution,
    duration,
    ...extra,
  }, store, upstream([]), acc, now);
}

async function main() {
  await assert.rejects(() => create(memoryStore(), account(), variant(), 4, ""), /missing_idempotency_key/);

  const replayStore = memoryStore();
  const replayAccount = account();
  const first = await create(replayStore, replayAccount);
  const second = await create(replayStore, replayAccount);
  assert.equal(first.id, second.id);
  assert.equal(replayAccount.ledger.filter((row) => row.type === "debit").length, 1);
  assert.equal(replayAccount.balance, 100_000 - 2_000);

  const poor = account(100);
  await assert.rejects(() => create(memoryStore(), poor), (error: unknown) => error instanceof VideoFlowError && error.code === "insufficient_credits");
  assert.equal(poor.balance, 100);

  await assert.rejects(() => create(memoryStore(), account(), variant({ model_type: "chat" })), (error: unknown) => error instanceof VideoFlowError && error.code === "model_not_video");
  await assert.rejects(() => create(memoryStore(), account(), variant({ enabled: false })), (error: unknown) => error instanceof VideoFlowError && error.code === "variant_disabled");
  assert.equal(reservePoints(variant(), 4), 2_000);
  assert.equal(reservePoints(variant({ sale_unit: "per_request", sale_points_per_unit: 800 }), 4), 800);
  assert.throws(() => reservePoints({ sale_unit: "other" as "per_second", sale_points_per_unit: 10 }, 4));

  const failStore = memoryStore();
  const failAccount = account();
  const failed = await createVideoJob({
    userId: "user-1", apiKeyId: null, idempotencyKey: "idem-fail-01", variant: variant(), requestId: "job-fail",
    model: "minimax-h3", prompt: "water", aspectRatio: "landscape", resolution: "480p", duration: 4,
  }, failStore, upstream([], { fail: "definite" }), failAccount, now);
  assert.equal(failed.status, "failed");
  assert.equal(failAccount.balance, 100_000);
  assert.equal(creditsOf(failed).credits_charged, 0);
  assert.equal(creditsOf(failed).credits_refunded, 2_000);

  const openStore = memoryStore();
  const openAccount = account();
  const open = await create(openStore, openAccount, variant(), 4, "idem-open-01");
  const processing = await reconcileOne(open, upstream([{ status: "running", progress: 30 }]), openStore, openAccount, now);
  assert.equal(processing.status, "processing");
  assert.equal(openAccount.ledger.filter((row) => row.type === "debit").length, 1);
  assert.equal(creditsOf(processing).credits_charged, 0);

  const successStore = memoryStore();
  const successAccount = account();
  const queued = await create(successStore, successAccount, variant(), 4, "idem-ok-0001");
  const client = upstream([{ status: "succeeded", results: [{ url: "https://example.test/video.mp4" }], usage: { duration: 2 } }]);
  const done = await reconcileOne(queued, client, successStore, successAccount, now);
  const doneAgain = await reconcileOne(done, client, successStore, successAccount, now);
  assert.equal(done.status, "succeeded");
  assert.equal(doneAgain.charged_points, 1_000);
  assert.equal(successAccount.ledger.filter((row) => row.reason === "video_settle_difference").length, 1);
  assert.equal(successAccount.usage.length, 1);
  assert.equal(successAccount.balance, 100_000 - 1_000);

  const onceStore = memoryStore();
  const onceAccount = account();
  const onceJob = await create(onceStore, onceAccount, variant(), 2, "idem-fail-02");
  const failPoll = upstream([{ status: "failed", error: "upstream failed" }]);
  await reconcileOne(onceJob, failPoll, onceStore, onceAccount, now);
  await reconcileOne((await onceStore.get(onceJob.id))!, failPoll, onceStore, onceAccount, now);
  assert.equal(onceAccount.ledger.filter((row) => row.type === "refund").length, 1);
  assert.equal(onceAccount.balance, 100_000);

  const raceStore = memoryStore();
  const raceAccount = account();
  const raceJob = await create(raceStore, raceAccount, variant(), 2, "idem-race-01");
  const racePoll = upstream([
    { status: "succeeded", results: [{ url: "https://example.test/a.mp4" }], usage: { duration: 2 } },
    { status: "succeeded", results: [{ url: "https://example.test/a.mp4" }], usage: { duration: 2 } },
  ]);
  await Promise.all([
    reconcileOne(raceJob, racePoll, raceStore, raceAccount, now),
    reconcileOne(raceJob, racePoll, raceStore, raceAccount, now),
  ]);
  assert.equal(raceAccount.ledger.filter((row) => row.type === "debit").length, 1);
  assert.equal(raceAccount.usage.length, 1);
  assert.equal(raceAccount.balance, 100_000 - 1_000);

  const requestVariant = variant({ sale_unit: "per_request", sale_points_per_unit: 900, id: "variant-request" });
  const requestAccount = account();
  const requestJob = await create(memoryStore(), requestAccount, requestVariant, 3, "idem-req-001");
  assert.equal(requestJob.reserved_points, 900);
  assert.equal(chargedPointsForSuccess(requestJob, 1), 900);

  const blocked = applyPoll({ ...queued, status: "processing" }, { status: "violation", progress: null, resultUrl: null, durationSeconds: null, error: "policy" }, now);
  assert.equal(blocked.job.status, "manual_review");
  assert.equal(blocked.job.error_code, "video_violation_unconfirmed");
  assert.equal(blocked.ledger.length, 0);

  const old = { ...queued, submitted_at: "2026-12-06T00:00:00.000Z", status: "processing" as const };
  const timed = applyPoll(old, { status: "running", progress: 1, resultUrl: null, durationSeconds: null, error: null }, now);
  assert.equal(timed.job.status, "timed_out");

  const review = applyPoll(queued, { status: "unknown", progress: null, resultUrl: null, durationSeconds: null, error: null }, now);
  assert.equal(review.job.status, "manual_review");
  assert.equal(review.ledger.length, 0);

  const missing = applyPoll(queued, { status: "succeeded", progress: 100, resultUrl: null, durationSeconds: 4, error: null }, now);
  assert.equal(missing.job.status, "manual_review");
  assert.equal(missing.job.error_code, "missing_result_url");

  const recoveredStore = memoryStore();
  const recoveredAccount = account();
  const parked = await create(recoveredStore, recoveredAccount, variant(), 2, "idem-restart");
  const resumed = await reconcileOne(parked, upstream([{ status: "succeeded", results: [{ url: "https://example.test/b.mp4" }], usage: { duration: 2 } }]), recoveredStore, recoveredAccount, now);
  assert.equal(resumed.status, "succeeded");
  assert.equal(publicCredits(resumed).credits_charged, resumed.charged_points);
  assert.equal(recoveredAccount.usage[0]?.credits_charged, resumed.charged_points);

  const body = buildGenerateBody({ model: "minimax-h3", prompt: "x", aspectRatio: "portrait", resolution: "480p", duration: 1 });
  assert.equal(body.replyType, "async");
  assert.equal(parseSubmit({ id: "task-1", status: "running" })?.upstreamJobId, "task-1");
  assert.equal(parseSubmit({}), null);

  assert.equal(isSellableVideoModel({
    modelType: "video", enabled: true, visible: true, routeEnabled: true, upstreamConfigured: true,
    variants: [{ enabled: true, sale_unit: "per_second", sale_points_per_unit: 500 }],
  }), true);
  assert.equal(isSellableVideoModel({
    modelType: "other", enabled: true, visible: true, routeEnabled: true, upstreamConfigured: true,
    variants: [{ enabled: true, sale_unit: "per_second", sale_points_per_unit: 500 }],
  }), false);
  assert.equal(isSellableVideoModel({
    modelType: "video", enabled: true, visible: true, routeEnabled: false, upstreamConfigured: true,
    variants: [{ enabled: true, sale_unit: "per_second", sale_points_per_unit: 500 }],
  }), false);
  const catalogPlans: RechargePlanRateInput[] = [
    { amount_cents: 1000, credits: 100_000, currency: "cny", enabled: true, visible: true, archived_at: null },
    { amount_cents: 2000, credits: 220_000, currency: "cny", enabled: true, visible: true, archived_at: null },
    { amount_cents: 4900, credits: 563_500, currency: "cny", enabled: true, visible: true, archived_at: null },
    { amount_cents: 9900, credits: 1_188_000, currency: "cny", enabled: true, visible: true, archived_at: null },
    { amount_cents: 49900, credits: 5_988_000, currency: "cny", enabled: true, visible: true, archived_at: null },
    { amount_cents: 99900, credits: 11_988_000, currency: "cny", enabled: true, visible: true, archived_at: null },
    { amount_cents: 1000, credits: 9_000_000, currency: "cny", enabled: false, visible: true, archived_at: null },
    { amount_cents: 1000, credits: 8_000_000, currency: "cny", enabled: true, visible: true, archived_at: "2026-01-01" },
  ];
  const rate = maxActivePointsPerRmb(catalogPlans);
  const activeRates = catalogPlans
    .filter((plan) => plan.enabled && plan.visible && !plan.archived_at)
    .map((plan) => (plan.credits * 100) / plan.amount_cents);
  assert.equal(rate, Math.max(...activeRates));
  assert.equal(DEFAULT_VIDEO_TARGET_GROSS_MARGIN, 0.3);
  const floor480 = minSafeSalePoints(0.05, DEFAULT_VIDEO_TARGET_GROSS_MARGIN, rate!);
  const floor768 = minSafeSalePoints(0.07, DEFAULT_VIDEO_TARGET_GROSS_MARGIN, rate!);
  const floor1080 = minSafeSalePoints(0.15, DEFAULT_VIDEO_TARGET_GROSS_MARGIN, rate!);
  assert.equal(suggestedSalePoints(floor480), 900);
  assert.equal(suggestedSalePoints(floor768), 1200);
  assert.equal(suggestedSalePoints(floor1080), 2600);
  const richer = maxActivePointsPerRmb([{ amount_cents: 1000, credits: 150_000, currency: "cny", enabled: true, visible: true, archived_at: null }]);
  assert.notEqual(richer, rate);
  assert.notEqual(suggestedSalePoints(minSafeSalePoints(0.05, DEFAULT_VIDEO_TARGET_GROSS_MARGIN, richer!)), 900);

  const gate = {
    plans: catalogPlans,
    targetGrossMargin: DEFAULT_VIDEO_TARGET_GROSS_MARGIN,
    routeEnabled: true,
    upstreamConfigured: true,
    protocolConfirmed: true,
    saleUnit: "per_second" as const,
    costUnit: "per_second" as const,
  };
  const loss = evaluateVideoProfit({ ...gate, salePoints: 500, upstreamCostRmb: 0.05 });
  assert.equal(loss.allow_enable, false);
  assert.ok(loss.blocks.includes("negative_margin"));
  assert.equal(loss.floor_gross_profit_rmb != null && loss.floor_gross_profit_rmb <= 0, true);
  for (const [points, cost] of [[750, 0.05], [1050, 0.07], [2250, 0.15]] as const) {
    const rejected = evaluateVideoProfit({ ...gate, salePoints: points, upstreamCostRmb: cost });
    assert.equal(rejected.allow_enable, false);
    assert.equal(profitMathAllows(rejected), false);
  }
  const approved = [
    evaluateVideoProfit({ ...gate, salePoints: 900, upstreamCostRmb: 0.05 }),
    evaluateVideoProfit({ ...gate, salePoints: 1200, upstreamCostRmb: 0.07 }),
    evaluateVideoProfit({ ...gate, salePoints: 2600, upstreamCostRmb: 0.15 }),
  ];
  for (const quote of approved) {
    assert.equal(quote.allow_enable, true);
    assert.equal(profitMathAllows(quote), quote.allow_enable);
    assert.ok((quote.floor_gross_profit_rmb ?? 0) > 0);
    assert.ok((quote.floor_gross_margin ?? 0) >= DEFAULT_VIDEO_TARGET_GROSS_MARGIN);
  }
  assert.equal(approved[1]?.floor_gross_margin, 0.3);
  assert.equal(approved[1]?.blocks.includes("margin_below_warning"), true);
  assert.equal(approved[1]?.allow_enable, true);
  const clear = evaluateVideoProfit({ ...gate, salePoints: 1000, upstreamCostRmb: 0.05 });
  assert.equal(clear.allow_enable, true);
  assert.ok((clear.floor_gross_margin ?? 0) >= VIDEO_WARN_GROSS_MARGIN);
  assert.equal(clear.blocks.includes("margin_below_warning"), false);
  const variantCosts = [
    { model_id: "minimax-h3", variant_key: "480p", video_unit: "per_second", video_rmb_per_unit: 0.05, effective_from: "2026-01-02T00:00:00Z" },
    { model_id: "minimax-h3", variant_key: "480p", video_unit: "per_second", video_rmb_per_unit: 0.99, effective_from: "2025-01-01T00:00:00Z" },
    { model_id: "minimax-h3", variant_key: "768p", video_unit: "per_second", video_rmb_per_unit: 0.07, effective_from: "2026-01-02T00:00:00Z" },
    { model_id: "minimax-h3", variant_key: "1080p", video_unit: "per_second", video_rmb_per_unit: 0.15, effective_from: "2026-01-02T00:00:00Z" },
    { model_id: "minimax-h3", variant_key: null, video_unit: "per_second", video_rmb_per_unit: 0.01, effective_from: "2026-12-01T00:00:00Z" },
    { model_id: "other-video", variant_key: "480p", video_unit: "per_second", video_rmb_per_unit: 9, effective_from: "2026-12-01T00:00:00Z" },
  ];
  assert.equal(selectVariantCost(variantCosts, "minimax-h3", "480p", "per_second")?.video_rmb_per_unit, 0.05);
  assert.equal(selectVariantCost(variantCosts, "minimax-h3", "768p", "per_second")?.video_rmb_per_unit, 0.07);
  assert.equal(selectVariantCost(variantCosts, "minimax-h3", "1080p", "per_second")?.video_rmb_per_unit, 0.15);
  assert.notEqual(selectVariantCost(variantCosts, "minimax-h3", "480p", "per_second")?.video_rmb_per_unit, 0.07);
  assert.notEqual(selectVariantCost(variantCosts, "minimax-h3", "480p", "per_second")?.video_rmb_per_unit, 0.15);
  assert.equal(selectVariantCost(variantCosts, "minimax-h3", "720p", "per_second"), undefined);
  const missingVariant = evaluateVideoProfit({ ...gate, salePoints: 900, upstreamCostRmb: null, variantCostMatched: false });
  assert.equal(missingVariant.allow_enable, false);
  assert.equal(missingVariant.blocks.includes("missing_variant_cost"), true);
  assert.equal(missingVariant.blocks.includes("upstream_cost_missing"), false);
  assert.equal(profitMathAllows(missingVariant), false);
  assert.equal(evaluateVideoProfit({ ...gate, salePoints: 900, upstreamCostRmb: null }).blocks.includes("upstream_cost_missing"), true);
  assert.equal(evaluateVideoProfit({ ...gate, plans: [], salePoints: 900, upstreamCostRmb: 0.05 }).blocks.includes("recharge_plan_missing"), true);
  assert.equal(evaluateVideoProfit({ ...gate, salePoints: 900, upstreamCostRmb: 0.05, routeEnabled: false }).allow_enable, false);

  const hiddenBase = {
    routeEnabled: true,
    modelFound: true,
    modelEnabled: true,
    modelVisible: false,
    variantEnabled: true,
    profitAllowsSale: true,
    upstreamConfigured: true,
    protocolConfirmed: true,
    smokePassed: false,
    billingClear: false,
    testUserIds: ["user-canary"],
  };
  assert.equal(decideVideoAccess({ ...hiddenBase, userId: "user-canary" }).mode, "canary");
  assert.equal(decideVideoAccess({ ...hiddenBase, userId: "user-canary", profitAllowsSale: false }).code, "variant_not_found");
  assert.equal(decideVideoAccess({ ...hiddenBase, userId: "user-canary", profitAllowsSale: profitMathAllows(approved[0]!) }).mode, "canary");
  assert.equal(decideVideoAccess({ ...hiddenBase, userId: "user-public" }).code, "variant_not_found");
  assert.equal(decideVideoAccess({ ...hiddenBase, userId: "user-canary", routeEnabled: false }).code, "route_disabled");
  assert.equal(decideVideoAccess({ ...hiddenBase, userId: "user-public", modelFound: false }).code, "variant_not_found");
  assert.equal(decideVideoAccess({
    ...hiddenBase,
    userId: "user-public",
    modelVisible: true,
    smokePassed: true,
    billingClear: true,
  }).mode, "public");
  assert.equal("skip_billing" in decideVideoAccess({ ...hiddenBase, userId: "user-canary" }), false);

  const batch = await reconcileVideoBatch({
    jobs: [queued, { ...queued, id: "job-bad", upstream_job_id: "bad" }],
    now,
    concurrency: 2,
    poll: async (job) => {
      if (job.id === "job-bad") throw new Error("poll failed");
      return { status: "running", progress: 5, resultUrl: null, durationSeconds: null, error: null };
    },
    persist: async () => undefined,
  });
  assert.equal(batch.errors, 1);
  assert.equal(batch.updated, 1);

  const sql = readFileSync(new URL("../supabase/migrations/0045_video_generation_billing.sql", import.meta.url), "utf8");
  for (const name of ["reserve_video_credits", "settle_video_credits", "refund_video_credits", "video_model_variants", "video_generation_jobs"]) {
    assert.ok(sql.includes(name), name);
  }
  assert.ok(sql.includes("insufficient_credits"));
  assert.equal(sql.includes("sk-"), false);
  assert.ok(sql.includes("set search_path = pg_catalog, public"));
  assert.ok(sql.includes("revoke all on function public.reserve_video_credits"));
  assert.ok(sql.includes("to service_role"));
  const grants = sql.split("\n").filter((line) => line.toLowerCase().includes("grant execute"));
  assert.ok(grants.length > 0);
  assert.ok(grants.every((line) => line.includes("service_role") && !line.includes("anon") && !line.includes("authenticated")));
  assert.ok(sql.includes("p_points is null or p_points <= 0"));
  assert.ok(sql.includes("p_charged is null or p_charged <= 0"));
  assert.ok(sql.includes("video_variant_profit_block"));
  assert.ok(sql.includes("values ('default', 0.30)"));
  assert.ok(sql.includes("v_target := 0.30"));
  const dbSource = readFileSync(new URL("../apps/dmit-api/src/video/videoDb.ts", import.meta.url), "utf8");
  assert.ok(dbSource.includes("evaluateVideoProfit"));
  assert.ok(dbSource.includes("profitMathAllows"));
  assert.ok(dbSource.includes("DEFAULT_VIDEO_TARGET_GROSS_MARGIN"));
  assert.ok(dbSource.includes("selectVariantCost"));
  assert.equal(dbSource.includes("function latestCost"), false);
  assert.ok(dbSource.indexOf("missing_variant_cost") < dbSource.indexOf("reserve_video_credits"));
  assert.ok(dbSource.indexOf("missing_variant_cost") < dbSource.indexOf("client().submit"));
  const costMigration = readFileSync(new URL("../supabase/migrations/0047_model_cost_variant_key.sql", import.meta.url), "utf8");
  assert.ok(costMigration.includes("variant_key"));
  assert.ok(costMigration.includes("missing_variant_cost"));
  assert.ok(costMigration.includes("variant_key = p_variant_key"));
  assert.equal(costMigration.includes("record_usage_and_debit"), false);
  assert.equal(costMigration.includes("debit_credits"), false);
  assert.ok(sql.includes("enabled = false"));
  const profitSource = readFileSync(new URL("../apps/dmit-api/src/video/videoProfit.ts", import.meta.url), "utf8");
  assert.equal(profitSource.includes("12000"), false);
  assert.equal(profitSource.includes("20000"), false);
  assert.equal(profitSource.includes("10_000"), false);

  const ledgerMatchesApi = (job: VideoJob, rows: VideoLedgerEntry[]) => {
    const credits = publicCredits(job);
    const debited = rows.filter((row) => row.type === "debit").reduce((sum, row) => sum + Math.abs(row.amount), 0);
    const refunded = rows.filter((row) => row.type === "refund").reduce((sum, row) => sum + row.amount, 0);
    assert.equal(debited, credits.credits_reserved);
    assert.equal(refunded, credits.credits_refunded);
    assert.equal(credits.credits_charged, job.status === "succeeded" ? job.charged_points : 0);
  };
  ledgerMatchesApi(done, successAccount.ledger);
  ledgerMatchesApi(failed, failAccount.ledger);

  console.log("TOK_VIDEO_E2E_UNIT_PASS");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
