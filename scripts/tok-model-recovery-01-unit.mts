/**
 * TOK-MODEL-RECOVERY-01
 * In-memory only. Does not connect to production Supabase.
 */
import assert from "node:assert/strict";

import { readFileSync } from "node:fs";

import {
  playgroundModelsRequestUrl,
  reconcilePlaygroundModel,
} from "../apps/web/app/dashboard/playground/playground-model-options.ts";
import {
  nextModelLoadRequestId,
  shouldApplyModelLoad,
} from "../apps/web/lib/admin/model-load-race.ts";
import { isUnavailableImageModel } from "../apps/dmit-api/src/upstream/imageModelAliases.ts";
import {
  adminModelQueryRange,
  classifyUpstreamModels,
  childAuditBasis,
  creditsFromPatch,
  deriveBulkAuditKey,
  fetchUpstreamModelList,
  normalizeAuditKey,
  normalizeImportedModelType,
  normalizeUpstreamModelType,
  parseUpstreamCatalogRow,
  readUpstreamModelType,
  recoveryActionForFlagChange,
  getLastBulkMaxInflight,
  isCustomerCatalogModel,
  isModelCallable,
  isPublicCatalogModel,
  pageModels,
  planModelPatchAudits,
  postgrestIlikeOr,
  publicationBlockReason,
  runBulkAction,
  runIdempotentBulk,
  selectableUpstreamOnlyIds,
  summarizeUpstreamDiffs,
  RECOVERY_SNAPSHOT_LOOKUP_LIMIT,
  completeFlagSnapshot,
  resolveBoundedRecoverySnapshot,
  selectRecoverySnapshot,
  shouldStoreRecoverySnapshot,
  BULK_CLAIM_LEASE_MS,
  BULK_MAX_CONCURRENCY,
  claimIsStale,
  BULK_MAX_ITEMS,
  BULK_BATCH_SIZE,
  type BulkAuditStore,
  type CatalogRecoveryRepo,
  type RecoveryModel,
  type StoredBulkAudit,
} from "../apps/dmit-api/src/catalog/modelCatalogRecovery.ts";

function model(partial: Partial<RecoveryModel> & { id: string }): RecoveryModel {
  return {
    display_name: partial.id,
    provider: "grsai",
    model_type: "chat",
    enabled: false,
    visible: false,
    pricing_enabled: false,
    pricing_visible: false,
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
    { id: "owner-change", owned_by: "other-provider" },
    { id: "Bad ID" },
  ],
  [
    { id: "same-chat", display_name: "Same" },
    { id: "renamed-chat", display_name: "Local Name" },
    { id: "owner-change", provider: "grsai" },
    { id: "only-local", display_name: "Local" },
  ]
);
assert.equal(classified.find((row) => row.id === "new-chat")?.diff, "upstream_only");
assert.equal(classified.find((row) => row.id === "new-chat")?.display_name, "New Chat");
assert.equal(classified.find((row) => row.id === "new-chat")?.model_type, "other");
assert.equal(classified.find((row) => row.id === "same-chat")?.diff, "existing");
assert.equal(classified.find((row) => row.id === "renamed-chat")?.diff, "changed");
assert.equal(classified.find((row) => row.id === "owner-change")?.reason, "provider");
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

const successfulFetch = await fetchUpstreamModelList({
  baseUrl: "https://upstream.test/v1",
  apiKey: "safe-test-key",
  fetcher: async () =>
    new Response(
      JSON.stringify({
        data: [
          {
            id: "remote-video",
            display_name: "Remote Video",
            owned_by: "grsai",
            model_type: "video",
          },
          { id: "remote-unknown", type: "multimodal" },
        ],
      }),
      { status: 200 }
    ),
});
assert.equal(successfulFetch.ok, true);
if (!successfulFetch.ok) throw new Error("upstream fetch fixture failed");
assert.deepEqual(successfulFetch.models[0], {
  id: "remote-video",
  display_name: "Remote Video",
  owned_by: "grsai",
  model_type: "video",
  type_explicit: true,
});
assert.equal(successfulFetch.models[1]?.model_type, "other");
assert.equal(normalizeUpstreamModelType("image"), "image");
assert.equal(normalizeUpstreamModelType("unknown"), "other");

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
const bulkInflight = getLastBulkMaxInflight();
assert.equal(bulkInflight, BULK_MAX_CONCURRENCY);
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

const publishedFlags = {
  enabled: true,
  visible: true,
  pricing_enabled: true,
  pricing_visible: true,
};
assert.equal(shouldStoreRecoverySnapshot("models.archive"), true);
assert.equal(shouldStoreRecoverySnapshot("models.update"), false);
assert.equal(shouldStoreRecoverySnapshot("models.publish"), false);
assert.equal(shouldStoreRecoverySnapshot("models.restore"), false);
assert.deepEqual(
  selectRecoverySnapshot([
    {
      action: "models.update",
      previous: {
        enabled: false,
        visible: false,
        pricing_enabled: false,
        pricing_visible: false,
      },
    },
    { action: "models.archive", previous: publishedFlags },
  ]),
  publishedFlags
);
assert.equal(
  selectRecoverySnapshot([
    { action: "models.restore", status: "succeeded", previous: null },
    { action: "models.archive", status: "succeeded", previous: publishedFlags },
  ]),
  null
);
assert.deepEqual(
  selectRecoverySnapshot([
    { action: "models.restore", status: "failed", previous: null },
    { action: "models.archive", status: "succeeded", previous: publishedFlags },
  ]),
  publishedFlags
);
assert.equal(
  postgrestIlikeOr(["id", "display_name", "provider"], "gpt-5.4"),
  'id.ilike."%gpt-5.4%",display_name.ilike."%gpt-5.4%",provider.ilike."%gpt-5.4%"'
);

const lifecycle = memoryRepo();
const imported = await runBulkAction({
  action: "import",
  ids: ["live-chat"],
  repo: lifecycle,
});
assert.ok(!("error" in imported));
const importedRow = lifecycle.rows.get("live-chat");
assert.ok(importedRow);
assert.equal(importedRow.enabled, false);
assert.equal(importedRow.visible, false);
assert.equal(importedRow.pricing_enabled, false);
assert.equal(importedRow.pricing_visible, false);
assert.equal(isModelCallable(importedRow), false);
assert.equal(isPublicCatalogModel(importedRow.enabled, importedRow.visible), false);
assert.equal(isCustomerCatalogModel(importedRow), false);
importedRow.input_credits_per_million_tokens = 11;
importedRow.output_credits_per_million_tokens = 13;
const publishedResult = await runBulkAction({
  action: "publish",
  ids: ["live-chat"],
  repo: lifecycle,
});
assert.ok(!("error" in publishedResult));
const publicRow = lifecycle.rows.get("live-chat")!;
assert.equal(isPublicCatalogModel(publicRow.enabled, publicRow.visible), true);
assert.equal(isCustomerCatalogModel(publicRow), true);
await runBulkAction({ action: "unlist", ids: ["live-chat"], repo: lifecycle });
const hiddenRow = lifecycle.rows.get("live-chat")!;
assert.equal(isPublicCatalogModel(hiddenRow.enabled, hiddenRow.visible), false);
assert.equal(isCustomerCatalogModel(hiddenRow), false);
assert.equal(hiddenRow.enabled, true);
assert.equal(hiddenRow.pricing_enabled, true);
assert.equal(hiddenRow.pricing_visible, false);
assert.equal(isModelCallable(hiddenRow), true);
await runBulkAction({ action: "disable", ids: ["live-chat"], repo: lifecycle });
assert.equal(isModelCallable(lifecycle.rows.get("live-chat")!), false);
assert.equal(lifecycle.rows.get("live-chat")?.pricing_visible, false);

const restoreSource = memoryRepo([
  model({
    id: "restore-chat",
    display_name: "Before",
    ...publishedFlags,
    input_credits_per_million_tokens: 8,
    output_credits_per_million_tokens: 9,
  }),
]);
await runBulkAction({ action: "archive", ids: ["restore-chat"], repo: restoreSource });
const archived = restoreSource.rows.get("restore-chat")!;
assert.deepEqual(archived.snapshot, publishedFlags);
archived.display_name = "Renamed";
const restoredAfterEdit = await runBulkAction({
  action: "restore",
  ids: ["restore-chat"],
  repo: restoreSource,
});
assert.ok(!("error" in restoredAfterEdit));
const restoredRow = restoreSource.rows.get("restore-chat")!;
assert.equal(restoredRow.display_name, "Renamed");
assert.equal(restoredRow.enabled, true);
assert.equal(restoredRow.visible, true);
assert.equal(restoredRow.pricing_enabled, true);
assert.equal(restoredRow.pricing_visible, true);
assert.equal(restoredRow.snapshot, null);

function memoryAudits(): BulkAuditStore & {
  rows: Map<string, StoredBulkAudit>;
  claim(record: StoredBulkAudit): Promise<"claimed" | "duplicate">;
} {
  const rows = new Map<string, StoredBulkAudit>();
  let tokens = 0;
  return {
    rows,
    async claim(record) {
      if (record.phase === "pricing" && record.index === 3) {
        throw new Error("child_audit_failed");
      }
      if (rows.has(record.key)) return "duplicate";
      rows.set(record.key, { ...record });
      return "claimed";
    },
    async acquire(record) {
      const existing = rows.get(record.key);
      if (existing?.status === "succeeded" && existing.bulk) {
        return { state: "replay", bulk: existing.bulk };
      }
      if (existing?.status === "pending" && !claimIsStale(existing.claimedAt)) {
        return { state: "busy" };
      }
      const token = `claim-${tokens += 1}`;
      const claimedAt = new Date().toISOString();
      if (!existing) {
        rows.set(record.key, {
          key: record.key,
          action: record.action,
          resourceId: "bulk",
          phase: "bulk",
          status: "pending",
          claimToken: token,
          claimedAt,
        });
        return { state: "acquired", token };
      }
      if (
        existing.claimToken &&
        existing.claimedAt &&
        existing.claimToken === token
      ) {
        return { state: "busy" };
      }
      existing.status = "pending";
      existing.claimToken = token;
      existing.claimedAt = claimedAt;
      existing.bulk = undefined;
      return { state: "acquired", token };
    },
    async renew(key, token) {
      const row = rows.get(key);
      if (!row || row.status !== "pending" || row.claimToken !== token) return false;
      row.claimedAt = new Date().toISOString();
      return true;
    },
    async complete(key, bulk, token) {
      const row = rows.get(key);
      if (!row || row.status !== "pending" || row.claimToken !== token) return false;
      row.status = "succeeded";
      row.bulk = bulk;
      return true;
    },
    async abandon(key, token) {
      const row = rows.get(key);
      if (!row || row.status !== "pending" || row.claimToken !== token) return;
      row.status = "failed";
    },
  };
}

const bulkKey = "bulk-request-20";
const auditStore = memoryAudits();
const auditedRows = new Map<string, RecoveryModel>();
let auditedWrites = 0;
const auditedRepo: CatalogRecoveryRepo = {
  async get(id) {
    const row = auditedRows.get(id);
    return row ? structuredClone(row) : null;
  },
  async insertImported() {
    throw new Error("not used");
  },
  async save(row, meta) {
    auditedWrites += 1;
    auditedRows.set(row.id, structuredClone(row));
    if (!meta) return;
    const modelKey = deriveBulkAuditKey({
      bulkKey,
      action: meta.action,
      modelId: row.id,
      index: meta.index,
      phase: "model",
    });
    const pricingKey = deriveBulkAuditKey({
      bulkKey,
      action: meta.action,
      modelId: row.id,
      index: meta.index,
      phase: "pricing",
    });
    assert.notEqual(modelKey, pricingKey);
    assert.notEqual(modelKey, bulkKey);
    assert.ok(modelKey.includes(bulkKey));
    assert.ok(modelKey.includes(String(meta.index)));
    assert.ok(modelKey.endsWith(":model"));
    assert.ok(pricingKey.endsWith(":pricing"));
    await auditStore.claim({
      key: modelKey,
      action: "models.unlist",
      resourceId: row.id,
      phase: "model",
      status: "succeeded",
      modelId: row.id,
      index: meta.index,
    });
    try {
      await auditStore.claim({
        key: pricingKey,
        action: "model_pricing.update",
        resourceId: row.id,
        phase: "pricing",
        status: "succeeded",
        modelId: row.id,
        index: meta.index,
      });
    } catch {
      assert.equal(meta.index, 3);
    }
  },
};
for (let index = 0; index < 20; index += 1) {
  auditedRows.set(
    `item-${index}`,
    model({
      id: `item-${index}`,
      enabled: true,
      visible: true,
      pricing_enabled: true,
      pricing_visible: true,
      input_credits_per_million_tokens: 2,
      output_credits_per_million_tokens: 3,
    })
  );
}
const firstBulk = await runIdempotentBulk({
  bulkKey,
  action: "unlist",
  ids: Array.from({ length: 20 }, (_, index) => `item-${index}`),
  repo: auditedRepo,
  audits: auditStore,
});
assert.equal(firstBulk.ok, true);
if (!firstBulk.ok) throw new Error("bulk");
assert.equal(firstBulk.replayed, false);
assert.equal(firstBulk.result.success, 20);
assert.equal(auditStore.rows.get(bulkKey)?.status, "succeeded");
const modelKeys = [...auditStore.rows.values()].filter((row) => row.phase === "model");
const pricingKeys = [...auditStore.rows.values()].filter((row) => row.phase === "pricing");
assert.equal(modelKeys.length, 20);
assert.equal(pricingKeys.length, 19);
assert.equal(new Set(modelKeys.map((row) => row.key)).size, 20);
assert.equal(new Set(pricingKeys.map((row) => row.key)).size, 19);
const writesAfterFirst = auditedWrites;
const replay = await runIdempotentBulk({
  bulkKey,
  action: "unlist",
  ids: Array.from({ length: 20 }, (_, index) => `item-${index}`),
  repo: auditedRepo,
  audits: auditStore,
});
assert.equal(replay.ok, true);
if (!replay.ok) throw new Error("replay");
assert.equal(replay.replayed, true);
assert.equal(auditedWrites, writesAfterFirst);
assert.equal(BULK_MAX_ITEMS, 100);
assert.equal(BULK_BATCH_SIZE, 20);
assert.equal(BULK_MAX_CONCURRENCY, 2);

const longKey = deriveBulkAuditKey({
  bulkKey: "k".repeat(180),
  action: "publish",
  modelId: "very-long-model-id",
  index: 4,
  phase: "pricing",
});
const longKeyAgain = deriveBulkAuditKey({
  bulkKey: "k".repeat(180),
  action: "publish",
  modelId: "very-long-model-id",
  index: 4,
  phase: "pricing",
});
const longModelKey = deriveBulkAuditKey({
  bulkKey: "k".repeat(180),
  action: "publish",
  modelId: "very-long-model-id",
  index: 4,
  phase: "model",
});
assert.equal(longKey, longKeyAgain);
assert.ok(longKey.length <= 128);
assert.notEqual(longKey, longModelKey);
assert.equal(longKey.includes("k".repeat(180)), false);

const pageRange = adminModelQueryRange(10, 50);
assert.equal(pageRange.from, 450);
assert.equal(pageRange.to, 499);
assert.equal(pageRange.to - pageRange.from + 1, 50);
const listSource = readFileSync(
  new URL("../apps/dmit-api/src/routes/adminModels.ts", import.meta.url),
  "utf8"
);
const listFn = listSource.slice(
  listSource.indexOf("export async function listAdminModelsPage"),
  listSource.indexOf("export async function loadModelFlagSnapshot")
);
assert.ok(listFn.includes(".range(range.from, range.to)"));
assert.equal(listFn.includes(".slice("), false);
assert.equal(listFn.includes("listAdminModels()"), false);
const patchFn = listSource.slice(
  listSource.indexOf("async function applyModelPatch"),
  listSource.indexOf("export async function createAdminModel")
);
assert.ok(patchFn.includes("rollback"));
assert.ok(patchFn.includes("pricingError"));
assert.ok(patchFn.includes("enabled: rollback.enabled"));
const archiveFn = listSource.slice(
  listSource.indexOf("export async function archiveAdminModel"),
  listSource.indexOf("export async function restoreAdminModel")
);
assert.ok(archiveFn.includes("recoveryActionForFlagChange"));
assert.ok(archiveFn.includes("archiveChangesFlags ? { previous: previousFlags }"));

assert.equal(childAuditBasis("body-key-1", "nonce-a"), "body-key-1");
assert.notEqual(childAuditBasis("", "nonce-a"), childAuditBasis("", "nonce-b"));
assert.equal(creditsFromPatch(undefined, 0, 100), 0);
assert.equal(creditsFromPatch(undefined, 1.5, 0), 1500);
assert.equal(
  publicationBlockReason({
    enabled: true,
    visible: true,
    pricing_enabled: true,
    model_type: "chat",
    input_credits_per_million_tokens: creditsFromPatch(undefined, 0, 100),
    output_credits_per_million_tokens: creditsFromPatch(undefined, 0, 80),
    image_credits_per_generation: 0,
  }),
  "pricing_required"
);
assert.equal(
  publicationBlockReason({
    enabled: true,
    visible: true,
    pricing_enabled: true,
    model_type: "chat",
    input_credits_per_million_tokens: creditsFromPatch(undefined, 2, 0),
    output_credits_per_million_tokens: creditsFromPatch(undefined, 3, 0),
    image_credits_per_generation: 0,
  }),
  null
);
assert.equal(normalizeImportedModelType("video"), "video");
assert.equal(normalizeImportedModelType("image"), "image");
assert.equal(normalizeImportedModelType("chat"), "chat");
assert.equal(normalizeImportedModelType("other"), "other");
assert.equal(normalizeImportedModelType("IMAGE"), "image");
assert.equal(normalizeImportedModelType("audio"), "other");
assert.equal(normalizeImportedModelType(undefined), "other");
assert.equal(normalizeImportedModelType(""), "other");
assert.equal(readUpstreamModelType("model").explicit, false);
assert.deepEqual(
  parseUpstreamCatalogRow({
    id: "nano-banana",
    name: "Nano Banana",
    owned_by: "grsai",
    model_type: "image",
  }),
  {
    id: "nano-banana",
    display_name: "Nano Banana",
    owned_by: "grsai",
    model_type: "image",
    type_explicit: true,
  }
);
assert.equal(
  parseUpstreamCatalogRow({ id: "mystery-model", type: "model" }).model_type,
  "other"
);
assert.equal(
  parseUpstreamCatalogRow({ id: "mystery-model", type: "model" }).type_explicit,
  false
);
assert.equal(JSON.stringify(parseUpstreamCatalogRow({ id: "safe" })).includes("sk-"), false);

const shelf = classifyUpstreamModels(
  [
    { id: "new-image", display_name: "New Image", owned_by: "grsai", model_type: "image", type_explicit: true },
    { id: "new-unknown", display_name: "Mystery", model_type: "other", type_explicit: false },
    { id: "kept-chat", display_name: "Kept", model_type: "chat", type_explicit: true },
    { id: "typed-chat", display_name: "Typed", model_type: "image", type_explicit: true },
  ],
  [
    { id: "kept-chat", display_name: "Kept", model_type: "chat" },
    { id: "typed-chat", display_name: "Typed", model_type: "chat" },
    { id: "only-local", display_name: "Local", model_type: "chat" },
  ]
);
assert.equal(shelf.find((row) => row.id === "new-image")?.model_type, "image");
assert.equal(shelf.find((row) => row.id === "new-image")?.display_name, "New Image");
assert.equal(shelf.find((row) => row.id === "new-image")?.owned_by, "grsai");
assert.equal(shelf.find((row) => row.id === "new-unknown")?.diff, "upstream_only");
assert.equal(shelf.find((row) => row.id === "new-unknown")?.model_type, "other");
assert.equal(shelf.find((row) => row.id === "typed-chat")?.diff, "changed");
assert.equal(shelf.find((row) => row.id === "typed-chat")?.reason, "model_type");
assert.equal(shelf.find((row) => row.id === "only-local")?.diff, "local_only");
const shelfCounts = summarizeUpstreamDiffs(shelf);
assert.equal(shelfCounts.upstream_only, 2);
assert.equal(shelfCounts.changed, 1);
assert.equal(shelfCounts.local_only, 1);
assert.equal(shelfCounts.existing, 1);
const manyNew = Array.from({ length: 120 }, (_, index) => ({
  id: `new-model-${index}`,
  diff: "upstream_only" as const,
}));
assert.equal(selectableUpstreamOnlyIds(manyNew).length, 100);
assert.equal(selectableUpstreamOnlyIds(shelf).includes("only-local"), false);
assert.equal(selectableUpstreamOnlyIds(shelf).includes("typed-chat"), false);

const shelfRepo = memoryRepo();
const shelfImport = await runBulkAction({
  action: "import",
  ids: ["new-image", "new-unknown"],
  drafts: [
    model({
      id: "new-image",
      display_name: "New Image",
      model_type: "image",
      enabled: true,
      visible: true,
      pricing_enabled: true,
      pricing_visible: true,
      image_credits_per_generation: 1400,
    }),
    model({
      id: "new-unknown",
      display_name: "Mystery",
      model_type: normalizeImportedModelType("not-a-type"),
      enabled: true,
      visible: true,
      pricing_enabled: true,
    }),
  ],
  repo: shelfRepo,
});
assert.equal(shelfImport.items.every((row) => row.status === "success"), true);
const importedImage = shelfRepo.rows.get("new-image");
const importedOther = shelfRepo.rows.get("new-unknown");
assert.equal(importedImage?.display_name, "New Image");
assert.equal(importedImage?.model_type, "image");
assert.equal(importedImage?.enabled, false);
assert.equal(importedImage?.visible, false);
assert.equal(importedImage?.pricing_enabled, false);
assert.equal(importedImage?.pricing_visible, false);
assert.equal(importedImage?.image_credits_per_generation, 0);
assert.equal(importedOther?.model_type, "other");
assert.equal(importedOther?.enabled, false);
assert.equal(importedOther?.pricing_enabled, false);
assert.equal(shelfRepo.rows.has("typed-chat"), false);
assert.equal(shelfRepo.rows.has("only-local"), false);
assert.equal(
  classifyUpstreamModels(
    [{ id: "same-chat" }],
    [{ id: "same-chat", display_name: "Pretty Name" }]
  ).find((row) => row.id === "same-chat")?.diff,
  "existing"
);

const dryRepo = memoryRepo([
  model({
    id: "dry-chat",
    enabled: true,
    visible: true,
    pricing_enabled: true,
    pricing_visible: true,
    input_credits_per_million_tokens: 4,
    output_credits_per_million_tokens: 5,
  }),
]);
const dryAudits = memoryAudits();
const dryKey = "dry-then-real";
const dryRun = await runIdempotentBulk({
  bulkKey: dryKey,
  action: "unlist",
  ids: ["dry-chat"],
  dryRun: true,
  repo: dryRepo,
  audits: dryAudits,
});
assert.equal(dryRun.ok, true);
assert.equal(dryRepo.rows.get("dry-chat")?.visible, true);
assert.equal(dryAudits.rows.has(dryKey), false);
const realAfterDry = await runIdempotentBulk({
  bulkKey: dryKey,
  action: "unlist",
  ids: ["dry-chat"],
  repo: dryRepo,
  audits: dryAudits,
});
assert.equal(realAfterDry.ok, true);
if (!realAfterDry.ok) throw new Error("real after dry");
assert.equal(realAfterDry.replayed, false);
assert.equal(dryRepo.rows.get("dry-chat")?.visible, false);

const pendingAudits = memoryAudits();
pendingAudits.rows.set("pending-key", {
  key: "pending-key",
  action: "models.bulk_action",
  resourceId: "bulk",
  phase: "bulk",
  status: "pending",
  claimToken: "live-owner",
  claimedAt: new Date().toISOString(),
});
const pendingRepo = memoryRepo([
  model({
    id: "pending-chat",
    enabled: true,
    visible: true,
    pricing_enabled: true,
    pricing_visible: true,
    input_credits_per_million_tokens: 4,
    output_credits_per_million_tokens: 5,
  }),
]);
const busy = await runIdempotentBulk({
  bulkKey: "pending-key",
  action: "disable",
  ids: ["pending-chat"],
  repo: pendingRepo,
  audits: pendingAudits,
});
assert.equal(busy.ok, false);
if (busy.ok) throw new Error("busy");
assert.equal(busy.error, "idempotency_in_progress");
assert.equal(pendingRepo.rows.get("pending-chat")?.enabled, true);

pendingAudits.rows.set("stale-key", {
  key: "stale-key",
  action: "models.bulk_action",
  resourceId: "bulk",
  phase: "bulk",
  status: "pending",
  claimToken: "dead-owner",
  claimedAt: new Date(Date.now() - BULK_CLAIM_LEASE_MS - 1000).toISOString(),
});
const staleRepo = memoryRepo([
  model({
    id: "stale-chat",
    enabled: true,
    visible: true,
    pricing_enabled: true,
    pricing_visible: true,
    input_credits_per_million_tokens: 4,
    output_credits_per_million_tokens: 5,
  }),
]);
let staleWrites = 0;
const originalSave = staleRepo.save.bind(staleRepo);
staleRepo.save = async (row, meta) => {
  staleWrites += 1;
  if (staleWrites === 1) {
    const overlapping = await runIdempotentBulk({
      bulkKey: "stale-key",
      action: "disable",
      ids: ["stale-chat"],
      repo: staleRepo,
      audits: pendingAudits,
    });
    assert.equal(overlapping.ok, false);
    if (overlapping.ok) throw new Error("overlap");
    assert.equal(overlapping.error, "idempotency_in_progress");
  }
  await originalSave(row, meta);
};
const resumed = await runIdempotentBulk({
  bulkKey: "stale-key",
  action: "disable",
  ids: ["stale-chat"],
  repo: staleRepo,
  audits: pendingAudits,
});
assert.equal(resumed.ok, true);
if (!resumed.ok) throw new Error("resume");
assert.equal(resumed.replayed, false);
assert.equal(staleWrites, 1);
assert.equal(staleRepo.rows.get("stale-chat")?.enabled, false);
assert.equal(pendingAudits.rows.get("stale-key")?.status, "succeeded");
assert.equal(claimIsStale(new Date(Date.now() - BULK_CLAIM_LEASE_MS - 1).toISOString()), true);
assert.equal(claimIsStale(new Date().toISOString()), false);

const formFlags = {
  enabled: true,
  visible: true,
  pricing_enabled: true,
  pricing_visible: true,
};
assert.equal(
  recoveryActionForFlagChange(formFlags, {
    enabled: false,
    visible: false,
    pricing_enabled: false,
    pricing_visible: false,
  }),
  "models.archive"
);
assert.equal(
  recoveryActionForFlagChange(formFlags, {
    ...formFlags,
    visible: false,
    pricing_visible: false,
  }),
  "models.unlist"
);
assert.equal(recoveryActionForFlagChange(formFlags, formFlags), null);
assert.equal(
  recoveryActionForFlagChange(
    {
      enabled: false,
      visible: false,
      pricing_enabled: false,
      pricing_visible: false,
    },
    {
      enabled: false,
      visible: false,
      pricing_enabled: false,
      pricing_visible: false,
    }
  ),
  null
);
const repeatRepo = memoryRepo([
  model({
    id: "repeat-chat",
    enabled: true,
    visible: true,
    pricing_enabled: true,
    pricing_visible: true,
    input_credits_per_million_tokens: 4,
    output_credits_per_million_tokens: 5,
  }),
]);
await runBulkAction({ action: "archive", ids: ["repeat-chat"], repo: repeatRepo });
const firstSnapshot = structuredClone(repeatRepo.rows.get("repeat-chat")?.snapshot);
await runBulkAction({ action: "archive", ids: ["repeat-chat"], repo: repeatRepo });
assert.deepEqual(repeatRepo.rows.get("repeat-chat")?.snapshot, firstSnapshot);
assert.equal(firstSnapshot?.enabled, true);
const repeatRestore = await runBulkAction({
  action: "restore",
  ids: ["repeat-chat"],
  repo: repeatRepo,
});
assert.ok(!("error" in repeatRestore));
assert.equal(repeatRepo.rows.get("repeat-chat")?.enabled, true);
assert.equal(repeatRepo.rows.get("repeat-chat")?.visible, true);
assert.equal(repeatRepo.rows.get("repeat-chat")?.pricing_visible, true);
assert.equal(
  reconcilePlaygroundModel("gpt-5.4", ["auto-fast", "auto-pro", "auto-cheap", "gpt-5"]),
  "auto-fast"
);
assert.equal(
  reconcilePlaygroundModel("gpt-5.4", ["auto-fast", "gpt-5.4"]),
  "gpt-5.4"
);
assert.equal(reconcilePlaygroundModel("auto-pro", ["auto-fast", "auto-pro"]), "auto-pro");
const modelsUrl = "https://api.tokfai.com/v1/models";
for (const raw of [
  undefined,
  "https://api.tokfai.com",
  "https://api.tokfai.com/",
  "https://api.tokfai.com/v1",
  "https://api.tokfai.com/v1/",
] as const) {
  assert.equal(
    playgroundModelsRequestUrl({ NEXT_PUBLIC_DMIT_API_BASE: raw }),
    modelsUrl
  );
}
assert.equal(
  playgroundModelsRequestUrl({
    NEXT_PUBLIC_API_BASE_URL: "https://api.tokfai.com/v1/",
    NEXT_PUBLIC_DMIT_API_BASE: "https://other.example/v1",
  }),
  modelsUrl
);
assert.notEqual(
  playgroundModelsRequestUrl({
    NEXT_PUBLIC_DMIT_API_BASE: "https://other.example/v1/",
  }),
  modelsUrl
);

const publicPricingSource = readFileSync(
  new URL("../apps/dmit-api/src/catalog/modelPricing.ts", import.meta.url),
  "utf8"
);
const publicPricingFn = publicPricingSource.slice(
  publicPricingSource.indexOf("export async function listPublicModelPricing"),
  publicPricingSource.indexOf("export function priceChatCreditsFromConfig")
);
const publicPricingLoop = publicPricingFn.slice(publicPricingFn.indexOf("for (const row"));
assert.ok(
  publicPricingLoop.includes(
    'billingType === "image" && isUnavailableImageModel(row.id)'
  )
);
assert.equal(publicPricingLoop.includes("isModelAllowedForImage"), false);
assert.equal(publicPricingLoop.includes("supabase("), false);
assert.equal(publicPricingLoop.includes("await "), false);
const catalogRows = [
  { id: "nano-banana-pro", billingType: "image", enabled: true, visible: true },
  { id: "nano-banana-2-cl", billingType: "image", enabled: true, visible: true },
  { id: "nano-banana", billingType: "image", enabled: true, visible: true },
  { id: "gpt-5.4", billingType: "chat", enabled: true, visible: true },
];
const customerCatalog = catalogRows.filter(
  (row) => !(row.billingType === "image" && isUnavailableImageModel(row.id))
);
assert.deepEqual(
  customerCatalog.map((row) => row.id),
  ["nano-banana", "gpt-5.4"]
);
assert.equal(isUnavailableImageModel("nano-banana"), false);

const longBulkKey = `idem-${"k".repeat(180)}`;
assert.equal(normalizeAuditKey(longBulkKey).length <= 128, true);
assert.equal(childAuditBasis(longBulkKey, "nonce"), normalizeAuditKey(longBulkKey));
const truncating = memoryAudits();
const truncate = (key: string) => key.slice(0, 128);
const acquireStored = truncating.acquire.bind(truncating);
const renewStored = truncating.renew.bind(truncating);
const completeStored = truncating.complete.bind(truncating);
const abandonStored = truncating.abandon.bind(truncating);
truncating.acquire = (record) => acquireStored({ ...record, key: truncate(record.key) });
truncating.renew = (key, token) => renewStored(truncate(key), token);
truncating.complete = (key, bulk, token) => completeStored(truncate(key), bulk, token);
truncating.abandon = (key, token) => abandonStored(truncate(key), token);
const longRepo = memoryRepo([
  model({
    id: "long-key-chat",
    enabled: true,
    visible: true,
    pricing_enabled: true,
    pricing_visible: true,
    input_credits_per_million_tokens: 4,
    output_credits_per_million_tokens: 5,
  }),
]);
const longFirst = await runIdempotentBulk({
  bulkKey: longBulkKey,
  action: "unlist",
  ids: ["long-key-chat"],
  repo: longRepo,
  audits: truncating,
});
assert.equal(longFirst.ok, true);
if (!longFirst.ok) throw new Error("long key");
assert.equal(longFirst.replayed, false);
assert.equal(longRepo.rows.get("long-key-chat")?.visible, false);
const longWrites = longRepo.writes;
const longReplay = await runIdempotentBulk({
  bulkKey: longBulkKey,
  action: "unlist",
  ids: ["long-key-chat"],
  repo: longRepo,
  audits: truncating,
});
assert.equal(longReplay.ok, true);
if (!longReplay.ok) throw new Error("long replay");
assert.equal(longReplay.replayed, true);
assert.equal(longRepo.writes, longWrites);

const hiddenPriced = {
  enabled: true,
  visible: false,
  pricing_enabled: true,
  pricing_visible: false,
};
const pricingDisabled = { ...hiddenPriced, pricing_enabled: false };
assert.equal(recoveryActionForFlagChange(hiddenPriced, pricingDisabled), "models.disable");
const disableAudits = planModelPatchAudits({
  action: "models.disable",
  flagChange: "models.disable",
  modelFields: [],
  pricingFields: ["enabled"],
  pricingChanged: true,
  previous: hiddenPriced,
  next: pricingDisabled,
});
assert.equal(disableAudits.length, 2);
assert.equal(disableAudits[0]?.resource, "model");
assert.equal(disableAudits[0]?.action, "models.disable");
assert.deepEqual(disableAudits[0]?.changedFields, ["pricing_enabled"]);
assert.deepEqual(disableAudits[0]?.previous, hiddenPriced);
assert.equal(disableAudits[1]?.resource, "pricing");
assert.equal(disableAudits[1]?.previous, null);
assert.deepEqual(
  selectRecoverySnapshot([
    {
      action: disableAudits[0]!.action,
      status: "succeeded",
      previous: disableAudits[0]!.previous,
    },
  ]),
  hiddenPriced
);

const listedFlags = {
  enabled: true,
  visible: true,
  pricing_enabled: true,
  pricing_visible: true,
};
const unlistedPricing = { ...listedFlags, pricing_visible: false };
assert.equal(recoveryActionForFlagChange(listedFlags, unlistedPricing), "models.unlist");
const unlistAudits = planModelPatchAudits({
  action: "models.unlist",
  flagChange: "models.unlist",
  modelFields: [],
  pricingFields: ["visible"],
  pricingChanged: true,
  previous: listedFlags,
  next: unlistedPricing,
});
assert.equal(unlistAudits[0]?.action, "models.unlist");
assert.deepEqual(unlistAudits[0]?.changedFields, ["pricing_visible"]);
assert.deepEqual(unlistAudits[0]?.previous, listedFlags);

const priceOnly = planModelPatchAudits({
  action: "models.update",
  flagChange: null,
  modelFields: [],
  pricingFields: ["input_credits_per_million_tokens", "output_credits_per_million_tokens"],
  pricingChanged: true,
  previous: listedFlags,
  next: listedFlags,
});
assert.equal(priceOnly.length, 1);
assert.equal(priceOnly[0]?.resource, "pricing");
assert.equal(priceOnly[0]?.previous, null);
for (const fields of [["display_name"], ["provider"], ["sort_order"]]) {
  const ordinary = planModelPatchAudits({
    action: "models.update",
    flagChange: null,
    modelFields: fields,
    pricingFields: [],
    pricingChanged: false,
    previous: listedFlags,
    next: listedFlags,
  });
  assert.equal(ordinary.length, 1);
  assert.equal(ordinary[0]?.previous, null);
  assert.equal(shouldStoreRecoverySnapshot(ordinary[0]!.action), false);
}

const mixed = planModelPatchAudits({
  action: "models.unlist",
  flagChange: "models.unlist",
  modelFields: ["visible"],
  pricingFields: ["visible"],
  pricingChanged: true,
  previous: listedFlags,
  next: { ...listedFlags, visible: false, pricing_visible: false },
});
assert.deepEqual(
  mixed.map((row) => row.resource),
  ["model", "pricing"]
);
const mixedKeys = {
  model: deriveBulkAuditKey({
    bulkKey: "patch-both",
    action: "unlist",
    modelId: "live-chat",
    index: 0,
    phase: "model",
  }),
  pricing: deriveBulkAuditKey({
    bulkKey: "patch-both",
    action: "unlist",
    modelId: "live-chat",
    index: 0,
    phase: "pricing",
  }),
};
assert.notEqual(mixedKeys.model, mixedKeys.pricing);
assert.equal(
  mixed[0]!.resource === "pricing" ? mixedKeys.pricing : mixedKeys.model,
  mixedKeys.model
);
assert.equal(
  mixed[1]!.resource === "pricing" ? mixedKeys.pricing : mixedKeys.model,
  mixedKeys.pricing
);
assert.deepEqual(
  selectRecoverySnapshot([
    { action: "models.restore", status: "failed", previous: null },
    {
      action: mixed[0]!.action,
      status: "succeeded",
      previous: mixed[0]!.previous,
    },
  ]),
  listedFlags
);

const updateSource = readFileSync(
  new URL("../apps/dmit-api/src/routes/adminModels.ts", import.meta.url),
  "utf8"
);
const updateFn = updateSource.slice(
  updateSource.indexOf("export async function updateAdminModel"),
  updateSource.indexOf("export async function patchAdminModel")
);
assert.ok(updateFn.includes("planModelPatchAudits"));
assert.equal(updateFn.includes("Object.keys(parsed.model).length > 0"), false);
assert.ok(updateFn.includes('planned.resource === "pricing"'));

const hiddenFlags = {
  enabled: true,
  visible: false,
  pricing_enabled: true,
  pricing_visible: true,
};
const archivedFlags = {
  enabled: false,
  visible: false,
  pricing_enabled: false,
  pricing_visible: false,
};
type AuditProbe = {
  id: string;
  createdAt: string;
  action: string;
  status: string;
  previous: unknown;
};
function boundedRecoveryRead(rows: AuditProbe[]) {
  const newest = (matches: AuditProbe[]) =>
    [...matches].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : b.id.localeCompare(a.id)))[
      0
    ] ?? null;
  const succeeded = rows.filter((row) => row.status === "succeeded");
  const snapshot = newest(
    succeeded.filter(
      (row) =>
        (row.action === "models.unlist" ||
          row.action === "models.disable" ||
          row.action === "models.archive") &&
        row.previous != null
    )
  );
  const restore = newest(succeeded.filter((row) => row.action === "models.restore"));
  return {
    queries: 2,
    limit: RECOVERY_SNAPSHOT_LOOKUP_LIMIT,
    rowsRead: (snapshot ? 1 : 0) + (restore ? 1 : 0),
    snapshot: resolveBoundedRecoverySnapshot({
      snapshot: snapshot ? { createdAt: snapshot.createdAt, previous: snapshot.previous } : null,
      restore: restore ? { createdAt: restore.createdAt, status: restore.status } : null,
    }),
  };
}
const noiseArchives = Array.from({ length: 25 }, (_, index) => ({
  id: `noise-${index}`,
  createdAt: `2026-02-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
  action: "models.archive",
  status: "succeeded",
  previous: null,
}));
const failedRestores = Array.from({ length: 25 }, (_, index) => ({
  id: `fail-${index}`,
  createdAt: `2026-03-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
  action: "models.restore",
  status: "failed",
  previous: null,
}));
const pendingRestores = Array.from({ length: 25 }, (_, index) => ({
  id: `pend-${index}`,
  createdAt: `2026-04-${String((index % 28) + 1).padStart(2, "0")}T00:00:00.000Z`,
  action: "models.restore",
  status: "pending",
  previous: null,
}));
const originalSnapshot: AuditProbe = {
  id: "snap-1",
  createdAt: "2026-01-01T00:00:00.000Z",
  action: "models.archive",
  status: "succeeded",
  previous: hiddenFlags,
};
const afterNoise = boundedRecoveryRead([
  ...noiseArchives,
  ...failedRestores,
  ...pendingRestores,
  originalSnapshot,
]);
assert.equal(noiseArchives.length, 25);
assert.equal(failedRestores.length, 25);
assert.equal(afterNoise.queries, 2);
assert.equal(afterNoise.limit, 1);
assert.equal(afterNoise.rowsRead, 1);
assert.ok(afterNoise.rowsRead < noiseArchives.length + failedRestores.length + 1);
assert.deepEqual(afterNoise.snapshot, hiddenFlags);
assert.equal(selectRecoverySnapshot(noiseArchives), null);
assert.deepEqual(
  resolveBoundedRecoverySnapshot({
    snapshot: { createdAt: "2026-01-01T00:00:00.000Z", previous: hiddenFlags },
    restore: { createdAt: "2026-01-02T00:00:00.000Z", status: "failed" },
  }),
  hiddenFlags
);
assert.deepEqual(
  resolveBoundedRecoverySnapshot({
    snapshot: { createdAt: "2026-01-01T00:00:00.000Z", previous: hiddenFlags },
    restore: { createdAt: "2026-01-02T00:00:00.000Z", status: "pending" },
  }),
  hiddenFlags
);
assert.equal(
  resolveBoundedRecoverySnapshot({
    snapshot: { createdAt: "2026-01-01T00:00:00.000Z", previous: hiddenFlags },
    restore: { createdAt: "2026-01-02T00:00:00.000Z", status: "succeeded" },
  }),
  null
);
assert.equal(
  resolveBoundedRecoverySnapshot({
    snapshot: { createdAt: "2026-01-02T00:00:00.000Z", previous: hiddenFlags },
    restore: { createdAt: "2026-01-02T00:00:00.000Z", status: "succeeded" },
  }),
  null
);
assert.deepEqual(
  resolveBoundedRecoverySnapshot({
    snapshot: { createdAt: "2026-01-03T00:00:00.000Z", previous: archivedFlags },
    restore: { createdAt: "2026-01-02T00:00:00.000Z", status: "succeeded" },
  }),
  archivedFlags
);
assert.equal(
  resolveBoundedRecoverySnapshot({
    snapshot: { createdAt: "2026-01-03T00:00:00.000Z", previous: { enabled: true } },
    restore: null,
  }),
  null
);
assert.equal(completeFlagSnapshot({ enabled: true, visible: false }), null);
assert.equal(RECOVERY_SNAPSHOT_LOOKUP_LIMIT, 1);
const snapshotFn = updateSource.slice(
  updateSource.indexOf("export async function loadModelFlagSnapshot"),
  updateSource.indexOf("function flagSnapshot")
);
assert.equal(snapshotFn.includes(".limit(20)"), false);
assert.equal(snapshotFn.includes("RECOVERY_SNAPSHOT_LOOKUP_LIMIT"), true);
assert.equal(snapshotFn.includes("Promise.all"), true);
assert.equal(snapshotFn.includes('.eq("status", "succeeded")'), true);
assert.equal(snapshotFn.includes("models.restore"), true);
assert.equal(snapshotFn.includes("result_payload->previous"), true);
assert.equal((snapshotFn.match(/lookup\(\)/g) ?? []).length, 2);

const generation = { current: 0 };
const requestA = nextModelLoadRequestId(generation.current);
generation.current = requestA;
const requestB = nextModelLoadRequestId(generation.current);
generation.current = requestB;
type ModelLoadState = {
  models: string;
  pageCount: number;
  total: number;
  selected: string;
  error: string | null;
  loading: boolean;
};
let loadState: ModelLoadState = {
  models: "",
  pageCount: 0,
  total: 0,
  selected: "stale",
  error: null,
  loading: true,
};
function applyLoad(requestId: number, patch: Partial<ModelLoadState>) {
  if (!shouldApplyModelLoad(generation.current, requestId)) return;
  loadState = { ...loadState, ...patch };
}
applyLoad(requestB, {
  models: "B",
  pageCount: 2,
  total: 60,
  selected: "",
  error: null,
  loading: false,
});
assert.equal(loadState.models, "B");
applyLoad(requestA, {
  models: "A",
  pageCount: 1,
  total: 10,
  selected: "a",
  error: null,
  loading: false,
});
assert.equal(loadState.models, "B");
assert.equal(loadState.pageCount, 2);
assert.equal(loadState.total, 60);
assert.equal(loadState.selected, "");
applyLoad(requestA, { error: "old failure", models: "A" });
assert.equal(loadState.error, null);
assert.equal(loadState.models, "B");
loadState = { ...loadState, loading: true };
applyLoad(requestA, { loading: false });
assert.equal(loadState.loading, true);
generation.current = nextModelLoadRequestId(generation.current);
applyLoad(requestB, { models: "unmounted", loading: false, error: "gone" });
assert.equal(loadState.models, "B");
assert.equal(loadState.loading, true);
assert.equal(loadState.error, null);

const panelSource = readFileSync(
  new URL("../apps/web/components/admin/admin-models-manage-panel.tsx", import.meta.url),
  "utf8"
);
const loadFn = panelSource.slice(
  panelSource.indexOf("const loadModels = useCallback"),
  panelSource.indexOf("const summaryStats")
);
assert.equal(loadFn.includes("limit: 50"), true);
assert.equal((loadFn.match(/shouldApplyModelLoad/g) ?? []).length, 3);
assert.equal(loadFn.includes("loadGeneration.current"), true);
assert.equal(panelSource.includes("loadGeneration.current += 1"), true);

console.log("TOKFAI_TOK_MODEL_RECOVERY_01_UNIT_PASS");
console.log(JSON.stringify({
  p95_ms: Number(p95.toFixed(3)),
  reads: samples.length,
  max_inflight: bulkInflight,
  catalog: catalog.length,
}));
