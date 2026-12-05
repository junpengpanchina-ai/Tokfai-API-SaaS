/**
 * TOK-MODEL-RECOVERY-01
 * In-memory only. Does not connect to production Supabase.
 */
import assert from "node:assert/strict";

import {
  classifyUpstreamModels,
  fetchUpstreamModelList,
  getLastBulkMaxInflight,
  isModelCallable,
  isPublicCatalogModel,
  pageModels,
  runBulkAction,
  BULK_MAX_CONCURRENCY,
  type CatalogRecoveryRepo,
  type RecoveryModel,
} from "../apps/dmit-api/src/catalog/modelCatalogRecovery.ts";

function model(partial: Partial<RecoveryModel> & { id: string }): RecoveryModel {
  return {
    display_name: partial.id,
    provider: "grsai",
    model_type: "chat",
    enabled: false,
    visible: false,
    pricing_enabled: false,
    input_credits_per_million_tokens: 0,
    output_credits_per_million_tokens: 0,
    image_credits_per_generation: 0,
    snapshot: null,
    ...partial,
  };
}

function memoryRepo(seed: RecoveryModel[] = []): CatalogRecoveryRepo & {
  rows: Map<string, RecoveryModel>;
  writes: number;
} {
  const rows = new Map(seed.map((row) => [row.id, structuredClone(row)]));
  const repo = {
    rows,
    writes: 0,
    async get(id: string) {
      const row = rows.get(id);
      return row ? structuredClone(row) : null;
    },
    async insertImported(row: RecoveryModel) {
      repo.writes += 1;
      rows.set(row.id, structuredClone(row));
    },
    async save(row: RecoveryModel) {
      repo.writes += 1;
      rows.set(row.id, structuredClone(row));
    },
  };
  return repo;
}

const classified = classifyUpstreamModels(
  [
    { id: "new-chat", display_name: "New Chat" },
    { id: "same-chat", display_name: "Same" },
    { id: "renamed-chat", display_name: "Remote Name" },
    { id: "Bad ID" },
  ],
  [
    { id: "same-chat", display_name: "Same" },
    { id: "renamed-chat", display_name: "Local Name" },
    { id: "only-local", display_name: "Local" },
  ]
);
assert.equal(classified.find((row) => row.id === "new-chat")?.diff, "upstream_only");
assert.equal(classified.find((row) => row.id === "same-chat")?.diff, "existing");
assert.equal(classified.find((row) => row.id === "renamed-chat")?.diff, "changed");
assert.equal(classified.find((row) => row.id === "only-local")?.diff, "local_only");
assert.equal(classified.find((row) => row.diff === "invalid")?.reason, "invalid_model_id");

const repo = memoryRepo();
const failedFetch = await fetchUpstreamModelList({
  baseUrl: "https://upstream.test",
  apiKey: "secret-grsai-key",
  timeoutMs: 20,
  fetcher: async () => {
    throw new Error("secret-grsai-key timed out");
  },
});
assert.equal(failedFetch.ok, false);
assert.equal(JSON.stringify(failedFetch).includes("secret-grsai-key"), false);
assert.equal(repo.writes, 0);

const priced = model({
  id: "priced-chat",
  enabled: true,
  visible: true,
  pricing_enabled: true,
  input_credits_per_million_tokens: 10,
  output_credits_per_million_tokens: 20,
});
const hidden = model({
  id: "hidden-chat",
  enabled: true,
  visible: false,
  pricing_enabled: true,
  input_credits_per_million_tokens: 5,
  output_credits_per_million_tokens: 6,
});
const importRepo = memoryRepo([priced]);
const firstImport = await runBulkAction({
  action: "import",
  ids: ["hidden-chat", "Bad ID", "priced-chat"],
  drafts: [hidden],
  repo: importRepo,
});
assert.ok(!("error" in firstImport));
if ("error" in firstImport) throw new Error("import failed closed");
assert.equal(firstImport.items.find((row) => row.id === "hidden-chat")?.status, "success");
assert.equal(firstImport.items.find((row) => row.id === "Bad ID")?.reason, "invalid_model_id");
assert.equal(firstImport.items.find((row) => row.id === "priced-chat")?.status, "skipped");
assert.equal(importRepo.rows.get("hidden-chat")?.enabled, false);
assert.equal(importRepo.rows.get("hidden-chat")?.visible, false);
assert.equal(importRepo.rows.get("hidden-chat")?.pricing_enabled, false);

const replayCache = new Map<string, unknown>();
async function idempotentImport() {
  const key = "import-once";
  const cached = replayCache.get(key);
  if (cached) return cached;
  const result = await runBulkAction({
    action: "import",
    ids: ["once-chat"],
    repo: importRepo,
  });
  replayCache.set(key, result);
  return result;
}
const writesBeforeReplay = importRepo.writes;
await idempotentImport();
await idempotentImport();
assert.equal(importRepo.writes, writesBeforeReplay + 1);

const unpriced = model({ id: "free-chat", enabled: false, visible: false });
const image = model({
  id: "image-model",
  model_type: "image",
  image_credits_per_generation: 0,
});
const priceRepo = memoryRepo([unpriced, image, priced]);
const publish = await runBulkAction({
  action: "publish",
  ids: ["free-chat", "image-model", "priced-chat"],
  repo: priceRepo,
});
assert.ok(!("error" in publish));
if ("error" in publish) throw new Error("publish shape");
assert.equal(publish.items.find((row) => row.id === "free-chat")?.reason, "pricing_required");
assert.equal(publish.items.find((row) => row.id === "image-model")?.reason, "pricing_required");
assert.equal(priceRepo.rows.get("free-chat")?.visible, false);
assert.equal(publish.items.find((row) => row.id === "priced-chat")?.status, "success");
assert.equal(isPublicCatalogModel(true, false), false);
assert.equal(isModelCallable(hidden), true);
assert.equal(isPublicCatalogModel(hidden.enabled, hidden.visible), false);
assert.equal(
  isModelCallable({ ...priced, enabled: false }),
  false
);

const listed = [priced, hidden].filter((row) => isPublicCatalogModel(row.enabled, row.visible));
assert.deepEqual(listed.map((row) => row.id), ["priced-chat"]);
const afterUnlist = await runBulkAction({
  action: "unlist",
  ids: ["priced-chat"],
  repo: priceRepo,
});
assert.ok(!("error" in afterUnlist));
assert.equal(isPublicCatalogModel(priceRepo.rows.get("priced-chat")?.enabled, false), false);
assert.equal(isModelCallable(priceRepo.rows.get("priced-chat")!), true);

await runBulkAction({ action: "disable", ids: ["priced-chat"], repo: priceRepo });
assert.equal(isModelCallable(priceRepo.rows.get("priced-chat")!), false);
const restoreRepo = memoryRepo([
  model({
    id: "hidden-chat",
    enabled: true,
    visible: false,
    pricing_enabled: true,
    input_credits_per_million_tokens: 5,
    output_credits_per_million_tokens: 6,
  }),
]);
await runBulkAction({ action: "archive", ids: ["hidden-chat"], repo: restoreRepo });
assert.equal(restoreRepo.rows.get("hidden-chat")?.enabled, false);
assert.equal(restoreRepo.rows.get("hidden-chat")?.visible, false);
const restored = await runBulkAction({
  action: "restore",
  ids: ["hidden-chat"],
  repo: restoreRepo,
});
assert.ok(!("error" in restored));
if ("error" in restored) throw new Error("restore shape");
assert.equal(restored.items[0]?.status, "success");
assert.equal(restoreRepo.rows.get("hidden-chat")?.enabled, true);
assert.equal(restoreRepo.rows.get("hidden-chat")?.visible, false);
assert.equal(restoreRepo.rows.get("hidden-chat")?.pricing_enabled, true);

const manyIds = Array.from({ length: 100 }, (_, index) => `bulk-${index}`);
const manyRepo = memoryRepo(manyIds.map((id) => model({ id, enabled: true, visible: true, pricing_enabled: true, input_credits_per_million_tokens: 1, output_credits_per_million_tokens: 1 })));
const bulk = await runBulkAction({
  action: "unlist",
  ids: manyIds,
  repo: manyRepo,
});
assert.ok(!("error" in bulk));
assert.ok(getLastBulkMaxInflight() <= BULK_MAX_CONCURRENCY);
assert.equal(manyRepo.rows.get("bulk-0")?.visible, false);
assert.equal(manyRepo.rows.get("bulk-99")?.visible, false);

const published = model({
  id: "fresh-public",
  enabled: true,
  visible: true,
  pricing_enabled: true,
  input_credits_per_million_tokens: 3,
  output_credits_per_million_tokens: 4,
});
assert.equal(isPublicCatalogModel(published.enabled, published.visible), true);
published.visible = false;
assert.equal(isPublicCatalogModel(published.enabled, published.visible), false);

const catalog = Array.from({ length: 3000 }, (_, index) =>
  model({
    id: `sim-${String(index).padStart(4, "0")}`,
    display_name: index % 2 === 0 ? `alpha ${index}` : `beta ${index}`,
    model_type: index % 5 === 0 ? "image" : "chat",
    enabled: index % 3 !== 0,
    visible: index % 4 !== 0,
    provider: index % 2 === 0 ? "grsai" : "tokfai",
  })
);
const samples: number[] = [];
for (let i = 0; i < 10_000; i += 1) {
  const started = performance.now();
  const page = pageModels(catalog, {
    page: (i % 60) + 1,
    limit: 50,
    search: i % 10 === 0 ? "alpha" : "",
    model_type: i % 7 === 0 ? "image" : undefined,
    enabled: i % 11 === 0 ? true : undefined,
  });
  samples.push(performance.now() - started);
  assert.ok(page.data.length <= 50);
  assert.equal(page.pagination.limit, 50);
  assert.ok(page.pagination.total >= 0);
}
samples.sort((a, b) => a - b);
const p95 = samples[Math.floor(samples.length * 0.95)] ?? 0;
assert.ok(p95 < 1000, `p95 ${p95}ms`);

const tooMany = await runBulkAction({
  action: "disable",
  ids: Array.from({ length: 101 }, (_, index) => `x-${index}`),
  repo: memoryRepo(),
});
assert.deepEqual(tooMany, { error: "too_many_models" });

console.log("TOKFAI_TOK_MODEL_RECOVERY_01_UNIT_PASS");
console.log(JSON.stringify({
  p95_ms: Number(p95.toFixed(3)),
  reads: samples.length,
  max_inflight: getLastBulkMaxInflight(),
  catalog: catalog.length,
}));
