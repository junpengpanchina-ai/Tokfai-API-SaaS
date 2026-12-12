import { createHash } from "node:crypto";

/**
 * Model catalog recovery helpers.
 *
 * enabled  — API calls are allowed when pricing is also valid.
 * visible  — listed on /v1/models and customer pages.
 * pricing.enabled — billing is on.
 *
 * visible=false does not by itself reject a call.
 * Soft unlist/archive only. Callers must not delete model rows.
 */

export const BULK_MAX_ITEMS = 100;
export const BULK_BATCH_SIZE = 20;
export const BULK_MAX_CONCURRENCY = 2;
export const BULK_CLAIM_LEASE_MS = 120_000;
/** Each recovery lookup reads one row. Callers issue two lookups, not a history window. */
export const RECOVERY_SNAPSHOT_LOOKUP_LIMIT = 1;
export const UPSTREAM_PREVIEW_TIMEOUT_MS = 10_000;
export const ADMIN_MODELS_DEFAULT_LIMIT = 50;
export const ADMIN_MODELS_MAX_LIMIT = 200;

export const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;

export type UpstreamDiffClass =
  | "upstream_only"
  | "existing"
  | "changed"
  | "local_only"
  | "invalid";

export type UpstreamModelIdentity = {
  id: string;
  display_name?: string | null;
  owned_by?: string | null;
  model_type?: RecoveryModelType | null;
  /** True when upstream sent a type field. Missing type does not count as a data change. */
  type_explicit?: boolean;
};

export type LocalModelIdentity = {
  id: string;
  display_name?: string | null;
  provider?: string | null;
  model_type?: string | null;
};

export type ClassifiedUpstreamModel = {
  id: string;
  diff: UpstreamDiffClass;
  reason?: string;
  display_name?: string | null;
  owned_by?: string | null;
  model_type?: RecoveryModelType | null;
};

export type RecoveryModelType = "chat" | "image" | "video" | "other";

export type FlagSnapshot = {
  enabled: boolean;
  visible: boolean;
  pricing_enabled: boolean;
  pricing_visible: boolean;
};

export const RECOVERY_SNAPSHOT_ACTIONS = [
  "models.unlist",
  "models.disable",
  "models.archive",
] as const;

export function shouldStoreRecoverySnapshot(action: string): boolean {
  return (RECOVERY_SNAPSHOT_ACTIONS as readonly string[]).includes(action);
}

export type PlannedPatchAudit = {
  action: string;
  resource: "model" | "pricing";
  changedFields: string[];
  previous: FlagSnapshot | null;
};

/**
 * Recovery audits are model-resource rows. A pricing-only flag change still
 * writes one, because restore reads previous from that row. Numeric price
 * edits stay on the pricing audit and carry no snapshot.
 */
export function planModelPatchAudits(args: {
  action: string;
  flagChange: string | null;
  modelFields: string[];
  pricingFields: string[];
  pricingChanged: boolean;
  previous: FlagSnapshot;
  next: FlagSnapshot;
}): PlannedPatchAudit[] {
  const audits: PlannedPatchAudit[] = [];
  const storeSnapshot = Boolean(
    args.flagChange && shouldStoreRecoverySnapshot(args.flagChange)
  );
  const pricingFlagFields: string[] = [];
  if (args.previous.pricing_enabled !== args.next.pricing_enabled) {
    pricingFlagFields.push("pricing_enabled");
  }
  if (args.previous.pricing_visible !== args.next.pricing_visible) {
    pricingFlagFields.push("pricing_visible");
  }
  if (storeSnapshot || args.modelFields.length > 0) {
    const changedFields = storeSnapshot
      ? [...args.modelFields, ...pricingFlagFields.filter((field) => !args.modelFields.includes(field))]
      : args.modelFields;
    audits.push({
      action: args.action,
      resource: "model",
      changedFields,
      previous: storeSnapshot ? args.previous : null,
    });
  }
  if (args.pricingChanged) {
    audits.push({
      action: "model_pricing.update",
      resource: "pricing",
      changedFields: args.pricingFields,
      previous: null,
    });
  }
  return audits;
}

/**
 * A form save has no recovery_action. Snapshot only when flags turn off.
 * Metadata and price-only edits, publish, and restore return null.
 */
export function recoveryActionForFlagChange(
  previous: FlagSnapshot,
  next: FlagSnapshot
): (typeof RECOVERY_SNAPSHOT_ACTIONS)[number] | null {
  const turnedOff =
    (previous.enabled && !next.enabled) ||
    (previous.visible && !next.visible) ||
    (previous.pricing_enabled && !next.pricing_enabled) ||
    (previous.pricing_visible && !next.pricing_visible);
  if (!turnedOff) return null;
  if (
    !next.enabled &&
    !next.visible &&
    !next.pricing_enabled &&
    !next.pricing_visible
  ) {
    return "models.archive";
  }
  if (!next.enabled || !next.pricing_enabled) return "models.disable";
  return "models.unlist";
}

/**
 * Newest-first audit rows. A later restore consumes the snapshot.
 * Publish and ordinary edits are not snapshot sources.
 */
export function completeFlagSnapshot(value: unknown): FlagSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Partial<FlagSnapshot>;
  if (
    typeof row.enabled !== "boolean" ||
    typeof row.visible !== "boolean" ||
    typeof row.pricing_enabled !== "boolean" ||
    typeof row.pricing_visible !== "boolean"
  ) {
    return null;
  }
  return {
    enabled: row.enabled,
    visible: row.visible,
    pricing_enabled: row.pricing_enabled,
    pricing_visible: row.pricing_visible,
  };
}

/**
 * Compare the newest complete snapshot with the newest succeeded restore.
 * Failed and pending restores do not consume the snapshot.
 * A succeeded restore at the same time or later does.
 */
export function resolveBoundedRecoverySnapshot(args: {
  snapshot: { createdAt: string; previous: unknown } | null;
  restore: { createdAt: string; status?: string | null } | null;
}): FlagSnapshot | null {
  const previous = args.snapshot ? completeFlagSnapshot(args.snapshot.previous) : null;
  if (!args.snapshot || !previous) return null;
  const restore = args.restore;
  if (restore && (restore.status ?? "succeeded") === "succeeded") {
    const snapshotTime = Date.parse(args.snapshot.createdAt);
    const restoreTime = Date.parse(restore.createdAt);
    if (
      Number.isFinite(snapshotTime) &&
      Number.isFinite(restoreTime) &&
      restoreTime >= snapshotTime
    ) {
      return null;
    }
  }
  return previous;
}

export function selectRecoverySnapshot(
  eventsNewestFirst: Array<{
    action: string;
    status?: string | null;
    previous?: FlagSnapshot | null;
  }>
): FlagSnapshot | null {
  for (const event of eventsNewestFirst) {
    if (event.status === "failed") continue;
    if (event.action === "models.restore") return null;
    if (!shouldStoreRecoverySnapshot(event.action)) continue;
    const previous = event.previous;
    if (
      previous &&
      typeof previous.enabled === "boolean" &&
      typeof previous.visible === "boolean" &&
      typeof previous.pricing_enabled === "boolean" &&
      typeof previous.pricing_visible === "boolean"
    ) {
      return previous;
    }
  }
  return null;
}

export type RecoveryModel = {
  id: string;
  display_name: string;
  provider: string;
  model_type: RecoveryModelType;
  enabled: boolean;
  visible: boolean;
  pricing_enabled: boolean;
  pricing_visible: boolean;
  input_credits_per_million_tokens: number;
  output_credits_per_million_tokens: number;
  image_credits_per_generation: number;
  snapshot: FlagSnapshot | null;
};

export type BulkActionName =
  | "import"
  | "publish"
  | "unlist"
  | "disable"
  | "archive"
  | "restore";

export type BulkItemStatus = "success" | "skipped" | "failed";

export type BulkItemResult = {
  id: string;
  status: BulkItemStatus;
  reason: string;
};

export type BulkRunResult = {
  dry_run: boolean;
  action: BulkActionName;
  items: BulkItemResult[];
  success: number;
  skipped: number;
  failed: number;
};

export type BulkWriteMeta = {
  index: number;
  action: BulkActionName;
};

export type CatalogRecoveryRepo = {
  get(id: string): Promise<RecoveryModel | null>;
  insertImported(model: RecoveryModel, meta?: BulkWriteMeta): Promise<void>;
  save(model: RecoveryModel, meta?: BulkWriteMeta): Promise<void>;
};

export type PageQuery = {
  page?: number;
  limit?: number;
  search?: string;
  model_type?: string;
  enabled?: boolean;
  visible?: boolean;
  provider?: string;
  status?: string;
};

export type PageResult<T> = {
  data: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    page_count: number;
  };
};

let lastBulkMaxInflight = 0;

export function getLastBulkMaxInflight(): number {
  return lastBulkMaxInflight;
}

/** A pending claim with no timestamp, or one older than the lease, can be taken over. */
export function claimIsStale(
  claimedAt: string | null | undefined,
  now = Date.now()
): boolean {
  if (!claimedAt) return true;
  const time = Date.parse(claimedAt);
  if (!Number.isFinite(time)) return true;
  return now - time >= BULK_CLAIM_LEASE_MS;
}

export function isLegalModelId(id: string): boolean {
  return MODEL_ID_PATTERN.test(id);
}

export function isPublicCatalogModel(
  enabled: boolean | null | undefined,
  visible: boolean | null | undefined
): boolean {
  return enabled === true && visible === true;
}

/** Customer Models page source: public model plus visible, enabled pricing. */
export function isCustomerCatalogModel(model: {
  enabled: boolean | null | undefined;
  visible: boolean | null | undefined;
  pricing_enabled: boolean | null | undefined;
  pricing_visible: boolean | null | undefined;
  model_type: string | null | undefined;
  input_credits_per_million_tokens: number | null | undefined;
  output_credits_per_million_tokens: number | null | undefined;
  image_credits_per_generation: number | null | undefined;
}): boolean {
  return (
    isPublicCatalogModel(model.enabled, model.visible) &&
    model.pricing_enabled === true &&
    model.pricing_visible === true &&
    modelHasPublishablePrice(model)
  );
}

export function adminModelQueryRange(
  page: number | undefined,
  limit: number | undefined
): { from: number; to: number; limit: number; page: number } {
  const safeLimit = clampLimit(limit);
  const safePage = clampPage(page);
  const from = (safePage - 1) * safeLimit;
  return { from, to: from + safeLimit - 1, limit: safeLimit, page: safePage };
}

const AUDIT_KEY_MAX = 128;

/** Same key for insert, read, renew, and child audits. Long keys use a stable hash. */
export function normalizeAuditKey(key: string | undefined): string {
  const trimmed = key?.trim() ?? "";
  if (trimmed.length <= AUDIT_KEY_MAX) return trimmed;
  const digest = createHash("sha256").update(trimmed).digest("hex");
  return `b1-${digest}`.slice(0, AUDIT_KEY_MAX);
}

/** Body or header key wins. Unkeyed requests get a per-request nonce, not a shared action prefix. */
export function childAuditBasis(requestKey: string | undefined, nonce: string): string {
  const key = normalizeAuditKey(requestKey);
  if (key) return key;
  const clean = nonce.trim();
  if (!clean) throw new Error("missing_audit_nonce");
  return `once-${clean}`;
}

/** Canonical million-token price, including legacy per-1k fields. Zero is a real value. */
export function creditsFromPatch(
  perMillion: unknown,
  per1k: unknown,
  existing: number | null | undefined
): number {
  if (typeof perMillion === "number" && Number.isFinite(perMillion)) return perMillion;
  if (typeof per1k === "number" && Number.isFinite(per1k)) return per1k * 1000;
  return existing ?? 0;
}

const EXPLICIT_MODEL_TYPES = new Set<RecoveryModelType>([
  "chat",
  "image",
  "video",
  "other",
]);

/** Explicit chat/image/video/other is kept. Missing or unknown values become other. */
export function readUpstreamModelType(value: unknown): {
  model_type: RecoveryModelType;
  explicit: boolean;
} {
  if (typeof value !== "string") return { model_type: "other", explicit: false };
  const token = value.trim().toLowerCase();
  if (!token || token === "model") return { model_type: "other", explicit: false };
  if (EXPLICIT_MODEL_TYPES.has(token as RecoveryModelType)) {
    return { model_type: token as RecoveryModelType, explicit: true };
  }
  return { model_type: "other", explicit: true };
}

export function normalizeImportedModelType(value: unknown): RecoveryModelType {
  return readUpstreamModelType(value).model_type;
}

export function parseUpstreamCatalogRow(
  row: Record<string, unknown>
): UpstreamModelIdentity {
  let typeRead = readUpstreamModelType(undefined);
  for (const key of ["model_type", "type"] as const) {
    const raw = row[key];
    if (typeof raw !== "string") continue;
    const token = raw.trim().toLowerCase();
    if (!token || token === "model") continue;
    typeRead = readUpstreamModelType(raw);
    break;
  }
  const named = [row.display_name, row.name].find(
    (value) => typeof value === "string" && value.trim().length > 0
  );
  return {
    id: typeof row.id === "string" ? row.id : "",
    display_name: typeof named === "string" ? named.trim() : null,
    owned_by: typeof row.owned_by === "string" ? row.owned_by : null,
    model_type: typeRead.model_type,
    type_explicit: typeRead.explicit,
  };
}

/**
 * Upstream type is informational until an admin adds pricing and publishes.
 * Unknown or missing values must not silently become billable Chat models.
 */
export function normalizeUpstreamModelType(value: unknown): RecoveryModelType {
  if (value === "image" || value === "video" || value === "chat") {
    return value;
  }
  return "other";
}

export function deriveBulkAuditKey(args: {
  bulkKey: string;
  action: string;
  modelId: string;
  index: number;
  phase: string;
}): string {
  const raw = `${args.bulkKey}:${args.action}:${args.modelId}:${args.index}:${args.phase}`;
  if (raw.length <= AUDIT_KEY_MAX) return raw;
  const digest = createHash("sha256").update(raw).digest("hex");
  return `b1-${digest}`.slice(0, AUDIT_KEY_MAX);
}

export function hasPositiveChatPrice(
  input: number | null | undefined,
  output: number | null | undefined
): boolean {
  return (input ?? 0) > 0 && (output ?? 0) > 0;
}

export function hasPositiveImagePrice(fixed: number | null | undefined): boolean {
  return (fixed ?? 0) > 0;
}

export function modelHasPublishablePrice(model: {
  model_type: string | null | undefined;
  input_credits_per_million_tokens: number | null | undefined;
  output_credits_per_million_tokens: number | null | undefined;
  image_credits_per_generation: number | null | undefined;
}): boolean {
  if (model.model_type === "image") {
    return hasPositiveImagePrice(model.image_credits_per_generation);
  }
  return hasPositiveChatPrice(
    model.input_credits_per_million_tokens,
    model.output_credits_per_million_tokens
  );
}

/**
 * A model may be called when it is enabled and its pricing is turned on
 * with a positive price. Visibility is not part of this check.
 */
export function isModelCallable(model: {
  enabled: boolean | null | undefined;
  pricing_enabled: boolean | null | undefined;
  model_type: string | null | undefined;
  input_credits_per_million_tokens: number | null | undefined;
  output_credits_per_million_tokens: number | null | undefined;
  image_credits_per_generation: number | null | undefined;
}): boolean {
  if (model.enabled !== true || model.pricing_enabled !== true) return false;
  return modelHasPublishablePrice(model);
}

/** Block publishing or turning billing on when the price is missing. */
export function publicationBlockReason(model: {
  enabled: boolean;
  visible: boolean;
  pricing_enabled: boolean;
  model_type: string | null | undefined;
  input_credits_per_million_tokens: number | null | undefined;
  output_credits_per_million_tokens: number | null | undefined;
  image_credits_per_generation: number | null | undefined;
}): "pricing_required" | null {
  const wouldPublish = model.enabled && model.visible;
  const wouldCharge = model.enabled && model.pricing_enabled;
  if (!wouldPublish && !wouldCharge) return null;
  if (!model.pricing_enabled) return "pricing_required";
  return modelHasPublishablePrice(model) ? null : "pricing_required";
}

export function classifyUpstreamModels(
  upstream: UpstreamModelIdentity[],
  local: LocalModelIdentity[]
): ClassifiedUpstreamModel[] {
  const localById = new Map(local.map((row) => [row.id, row]));
  const seenUpstream = new Set<string>();
  const rows: ClassifiedUpstreamModel[] = [];

  for (const item of upstream) {
    const id = item.id?.trim() ?? "";
    const meta = {
      display_name: item.display_name ?? null,
      owned_by: item.owned_by ?? null,
      model_type: item.model_type ?? "other",
    };
    if (!isLegalModelId(id)) {
      rows.push({
        id: id || "(empty)",
        diff: "invalid",
        reason: "invalid_model_id",
        ...meta,
      });
      continue;
    }
    seenUpstream.add(id);
    const current = localById.get(id);
    if (!current) {
      rows.push({ id, diff: "upstream_only", ...meta });
      continue;
    }
    const reasons: string[] = [];
    const upstreamDisplay = (item.display_name ?? "").trim();
    const localDisplay = (current.display_name ?? "").trim();
    if (upstreamDisplay && localDisplay && upstreamDisplay !== localDisplay) {
      reasons.push("display_name");
    }
    const upstreamOwner = (item.owned_by ?? "").trim();
    const localProvider = (current.provider ?? "").trim();
    if (upstreamOwner && localProvider && upstreamOwner !== localProvider) {
      reasons.push("provider");
    }
    if (!reasons.includes("display_name") && !reasons.includes("provider")) {
      const upstreamName = (item.display_name ?? item.owned_by ?? "").trim();
      const localName = (current.display_name ?? current.provider ?? "").trim();
      if (upstreamName && localName && upstreamName !== localName) {
        reasons.push("display_name");
      }
    }
    if (
      item.type_explicit === true &&
      item.model_type &&
      current.model_type &&
      item.model_type !== current.model_type
    ) {
      reasons.push("model_type");
    }
    if (reasons.length > 0) {
      rows.push({ id, diff: "changed", reason: reasons.join(","), ...meta });
      continue;
    }
    rows.push({ id, diff: "existing", ...meta });
  }

  for (const row of local) {
    if (!seenUpstream.has(row.id)) {
      rows.push({ id: row.id, diff: "local_only" });
    }
  }

  return rows;
}

export function summarizeUpstreamDiffs(
  items: Array<{ diff: UpstreamDiffClass }>
): Record<UpstreamDiffClass, number> {
  const counts: Record<UpstreamDiffClass, number> = {
    upstream_only: 0,
    existing: 0,
    changed: 0,
    local_only: 0,
    invalid: 0,
  };
  for (const item of items) counts[item.diff] += 1;
  return counts;
}

/** New upstream ids an operator may import in one request. */
export function selectableUpstreamOnlyIds(
  items: Array<{ id: string; diff: UpstreamDiffClass }>,
  max = BULK_MAX_ITEMS
): string[] {
  const ids: string[] = [];
  for (const item of items) {
    if (item.diff !== "upstream_only") continue;
    if (!isLegalModelId(item.id)) continue;
    ids.push(item.id);
    if (ids.length >= max) break;
  }
  return ids;
}

export function pageModels<T extends { id: string; display_name?: string | null; provider?: string | null; model_type?: string | null; enabled?: boolean | null; visible?: boolean | null }>(
  models: T[],
  query: PageQuery
): PageResult<T> {
  const limit = clampLimit(query.limit);
  const page = clampPage(query.page);
  const search = (query.search ?? "").trim().toLowerCase();

  const filtered = models.filter((model) => {
    if (query.model_type && model.model_type !== query.model_type) return false;
    if (query.provider && model.provider !== query.provider) return false;
    if (typeof query.enabled === "boolean" && model.enabled !== query.enabled) {
      return false;
    }
    if (typeof query.visible === "boolean" && model.visible !== query.visible) {
      return false;
    }
    if (query.status === "available" && !(model.enabled && model.visible)) return false;
    if (query.status === "hidden" && !(model.enabled && !model.visible)) return false;
    if (query.status === "coming_soon" && !(!model.enabled && model.visible)) {
      return false;
    }
    if (query.status === "archived" && !(!model.enabled && !model.visible)) {
      return false;
    }
    if (query.status === "disabled" && model.enabled !== false) return false;
    if (!search) return true;
    return (
      model.id.toLowerCase().includes(search) ||
      (model.display_name ?? "").toLowerCase().includes(search) ||
      (model.provider ?? "").toLowerCase().includes(search)
    );
  });

  const start = (page - 1) * limit;
  const data = filtered.slice(start, start + limit);
  const total = filtered.length;
  return {
    data,
    pagination: {
      page,
      limit,
      total,
      page_count: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export function clampLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit) || !limit || limit < 1) return ADMIN_MODELS_DEFAULT_LIMIT;
  return Math.min(ADMIN_MODELS_MAX_LIMIT, Math.trunc(limit));
}

export function clampPage(page: number | undefined): number {
  if (!Number.isFinite(page) || !page || page < 1) return 1;
  return Math.trunc(page);
}

export function sanitizeSearch(raw: string | undefined): string {
  return (raw ?? "").replace(/[%_,()*\\"]/g, "").trim().slice(0, 80);
}

/** Quote ilike values so dots in model ids stay inside the PostgREST filter. */
export function postgrestIlikeOr(columns: string[], raw: string | undefined): string | null {
  const term = sanitizeSearch(raw);
  if (!term || columns.length === 0) return null;
  const pattern = `"%${term}%"`;
  return columns.map((column) => `${column}.ilike.${pattern}`).join(",");
}

function nextWithSnapshot(
  current: RecoveryModel,
  flags: Partial<FlagSnapshot>
): RecoveryModel {
  const nextFlags: FlagSnapshot = {
    enabled: flags.enabled ?? current.enabled,
    visible: flags.visible ?? current.visible,
    pricing_enabled: flags.pricing_enabled ?? current.pricing_enabled,
    pricing_visible: flags.pricing_visible ?? current.pricing_visible,
  };
  const changed = recoveryActionForFlagChange(snapshotOf(current), nextFlags);
  return {
    ...current,
    ...nextFlags,
    snapshot: changed ? snapshotOf(current) : current.snapshot,
  };
}

function snapshotOf(model: RecoveryModel): FlagSnapshot {
  return {
    enabled: model.enabled,
    visible: model.visible,
    pricing_enabled: model.pricing_enabled,
    pricing_visible: model.pricing_visible,
  };
}

function blankImport(input: {
  id: string;
  display_name?: string;
  provider?: string;
  model_type?: RecoveryModelType;
}): RecoveryModel {
  return {
    id: input.id,
    display_name: input.display_name?.trim() || input.id,
    provider: input.provider?.trim() || "grsai",
    model_type: normalizeImportedModelType(input.model_type),
    enabled: false,
    visible: false,
    pricing_enabled: false,
    pricing_visible: false,
    input_credits_per_million_tokens: 0,
    output_credits_per_million_tokens: 0,
    image_credits_per_generation: 0,
    snapshot: null,
  };
}

async function applyOne(
  action: BulkActionName,
  id: string,
  repo: CatalogRecoveryRepo,
  draft: RecoveryModel | null,
  dryRun: boolean,
  index: number
): Promise<BulkItemResult> {
  if (!isLegalModelId(id)) {
    return { id: id || "(empty)", status: "failed", reason: "invalid_model_id" };
  }

  if (action === "import") {
    const existing = await repo.get(id);
    if (existing) {
      return { id, status: "skipped", reason: "duplicate_model" };
    }
    const created: RecoveryModel = {
      ...(draft ?? blankImport({ id })),
      id,
      enabled: false,
      visible: false,
      pricing_enabled: false,
      pricing_visible: false,
      input_credits_per_million_tokens: 0,
      output_credits_per_million_tokens: 0,
      image_credits_per_generation: 0,
      snapshot: null,
    };
    if (!dryRun) {
      try {
        await repo.insertImported(created, { index, action });
      } catch (error) {
        return { id, status: "failed", reason: safeBulkError(error) };
      }
    }
    return { id, status: "success", reason: "imported_disabled" };
  }

  const current = await repo.get(id);
  if (!current) return { id, status: "failed", reason: "model_not_found" };

  if (action === "publish") {
    const next: RecoveryModel = {
      ...current,
      enabled: true,
      visible: true,
      pricing_enabled: true,
      pricing_visible: true,
      snapshot: null,
    };
    if (publicationBlockReason(next)) {
      return { id, status: "failed", reason: "pricing_required" };
    }
    if (!dryRun) {
      try {
        await repo.save(next, { index, action });
      } catch (error) {
        return { id, status: "failed", reason: safeBulkError(error) };
      }
    }
    return { id, status: "success", reason: "published" };
  }

  if (action === "unlist") {
    const next = nextWithSnapshot(current, {
      visible: false,
      pricing_visible: false,
    });
    if (!dryRun) {
      try {
        await repo.save(next, { index, action });
      } catch (error) {
        return { id, status: "failed", reason: safeBulkError(error) };
      }
    }
    return { id, status: "success", reason: "unlisted" };
  }

  if (action === "disable") {
    const next = nextWithSnapshot(current, {
      enabled: false,
      visible: false,
      pricing_enabled: false,
      pricing_visible: false,
    });
    if (!dryRun) {
      try {
        await repo.save(next, { index, action });
      } catch (error) {
        return { id, status: "failed", reason: safeBulkError(error) };
      }
    }
    return { id, status: "success", reason: "disabled" };
  }

  if (action === "archive") {
    const next = nextWithSnapshot(current, {
      enabled: false,
      visible: false,
      pricing_enabled: false,
      pricing_visible: false,
    });
    if (!dryRun) {
      try {
        await repo.save(next, { index, action });
      } catch (error) {
        return { id, status: "failed", reason: safeBulkError(error) };
      }
    }
    return { id, status: "success", reason: "archived" };
  }

  const previous = current.snapshot;
  if (!previous) {
    return { id, status: "failed", reason: "missing_snapshot" };
  }
  const restored: RecoveryModel = {
    ...current,
    enabled: previous.enabled,
    visible: previous.visible,
    pricing_enabled: previous.pricing_enabled,
    pricing_visible: previous.pricing_visible,
    snapshot: null,
  };
  if (publicationBlockReason(restored)) {
    return { id, status: "failed", reason: "pricing_required" };
  }
  if (!dryRun) {
    try {
      await repo.save(restored, { index, action });
    } catch (error) {
      return { id, status: "failed", reason: safeBulkError(error) };
    }
  }
  return { id, status: "success", reason: "restored" };
}

function safeBulkError(error: unknown): string {
  const message = error instanceof Error ? error.message : "write_failed";
  if (
    message === "pricing_required" ||
    message === "model_not_found" ||
    message === "invalid_model_id" ||
    message === "duplicate_model" ||
    message === "model_already_exists"
  ) {
    return message === "model_already_exists" ? "duplicate_model" : message;
  }
  return "write_failed";
}

export async function runBulkAction(args: {
  action: BulkActionName;
  ids: string[];
  drafts?: RecoveryModel[];
  dryRun?: boolean;
  repo: CatalogRecoveryRepo;
  beforeBatch?: () => Promise<boolean>;
}): Promise<BulkRunResult | { error: "too_many_models" | "idempotency_lost" }> {
  if (args.ids.length > BULK_MAX_ITEMS) return { error: "too_many_models" };
  const dryRun = args.dryRun === true;
  const drafts = new Map((args.drafts ?? []).map((row) => [row.id, row]));
  const items: BulkItemResult[] = [];
  lastBulkMaxInflight = 0;

  for (let offset = 0; offset < args.ids.length; offset += BULK_BATCH_SIZE) {
    if (args.beforeBatch && !(await args.beforeBatch())) {
      return { error: "idempotency_lost" };
    }
    const batch = args.ids.slice(offset, offset + BULK_BATCH_SIZE);
    const batchResults = await mapLimited(batch, BULK_MAX_CONCURRENCY, (id, batchIndex) =>
      applyOne(
        args.action,
        id,
        args.repo,
        drafts.get(id) ?? null,
        dryRun,
        offset + batchIndex
      )
    );
    items.push(...batchResults);
  }

  return {
    dry_run: dryRun,
    action: args.action,
    items,
    success: items.filter((row) => row.status === "success").length,
    skipped: items.filter((row) => row.status === "skipped").length,
    failed: items.filter((row) => row.status === "failed").length,
  };
}

async function mapLimited<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  let inflight = 0;

  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      inflight += 1;
      lastBulkMaxInflight = Math.max(lastBulkMaxInflight, inflight);
      await Promise.resolve();
      try {
        results[index] = await fn(items[index]!, index);
      } finally {
        inflight -= 1;
      }
    }
  }

  const workers = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

export type StoredBulkAudit = {
  key: string;
  action: string;
  resourceId: string;
  phase: "bulk" | "model" | "pricing";
  status: "pending" | "succeeded" | "failed";
  modelId?: string;
  index?: number;
  bulk?: BulkRunResult;
  claimToken?: string | null;
  claimedAt?: string | null;
};

export type BulkAcquireResult =
  | { state: "acquired"; token: string }
  | { state: "replay"; bulk: BulkRunResult }
  | { state: "busy" };

export interface BulkAuditStore {
  acquire(record: { key: string; action: string }): Promise<BulkAcquireResult>;
  renew(key: string, token: string): Promise<boolean>;
  complete(key: string, bulk: BulkRunResult, token: string): Promise<boolean>;
  abandon(key: string, token: string): Promise<void>;
}

export async function runIdempotentBulk(args: {
  bulkKey: string;
  action: BulkActionName;
  ids: string[];
  drafts?: RecoveryModel[];
  dryRun?: boolean;
  repo: CatalogRecoveryRepo;
  audits: BulkAuditStore;
}): Promise<
  | { ok: true; result: BulkRunResult; replayed: boolean }
  | { ok: false; error: "too_many_models" | "idempotency_in_progress" | "bulk_audit_failed" }
> {
  if (args.ids.length > BULK_MAX_ITEMS) return { ok: false, error: "too_many_models" };

  const bulkKey = normalizeAuditKey(args.bulkKey);
  // Dry runs must not occupy the idempotency key. A later real request can still write.
  const trackAudit = Boolean(bulkKey) && args.dryRun !== true;
  let claimToken = "";
  if (trackAudit) {
    const slot = await args.audits.acquire({
      key: bulkKey,
      action: args.action === "import" ? "models.bulk_import" : "models.bulk_action",
    });
    if (slot.state === "replay") {
      return { ok: true, result: slot.bulk, replayed: true };
    }
    if (slot.state === "busy") return { ok: false, error: "idempotency_in_progress" };
    claimToken = slot.token;
  }

  let outcome: BulkRunResult | { error: "too_many_models" | "idempotency_lost" };
  try {
    outcome = await runBulkAction({
      action: args.action,
      ids: args.ids,
      drafts: args.drafts,
      dryRun: args.dryRun,
      repo: args.repo,
      beforeBatch: trackAudit
        ? () => args.audits.renew(bulkKey, claimToken)
        : undefined,
    });
  } catch (error) {
    if (trackAudit && claimToken) await args.audits.abandon(bulkKey, claimToken);
    throw error;
  }
  if ("error" in outcome) {
    if (outcome.error === "idempotency_lost") {
      return { ok: false, error: "idempotency_in_progress" };
    }
    if (trackAudit && claimToken) await args.audits.abandon(bulkKey, claimToken);
    return { ok: false, error: outcome.error };
  }

  if (trackAudit) {
    const saved = await args.audits.complete(bulkKey, outcome, claimToken);
    if (!saved) {
      await args.audits.abandon(bulkKey, claimToken);
      return { ok: false, error: "bulk_audit_failed" };
    }
  }
  return { ok: true, result: outcome, replayed: false };
}

export function redactSecret(value: string, secret: string | undefined): string {
  if (!secret || secret.length < 4) return value.replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  return value.split(secret).join("[redacted]").replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
}

export type UpstreamPreviewFetchResult =
  | { ok: true; models: UpstreamModelIdentity[] }
  | { ok: false; error: "upstream_not_configured" | "upstream_unavailable" };

/**
 * Read upstream /v1/models. One retry. Timeout is 10 seconds per attempt.
 * The API key is never returned and is stripped from error text.
 */
export async function fetchUpstreamModelList(args: {
  baseUrl: string | undefined;
  apiKey: string | undefined;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}): Promise<UpstreamPreviewFetchResult> {
  const base = args.baseUrl?.trim();
  const apiKey = args.apiKey?.trim();
  if (!base || !apiKey) return { ok: false, error: "upstream_not_configured" };

  const root = base.replace(/\/+$/, "").replace(/\/v1$/, "");
  const url = `${root}/v1/models`;
  const fetcher = args.fetcher ?? fetch;
  const timeoutMs = args.timeoutMs ?? UPSTREAM_PREVIEW_TIMEOUT_MS;
  let lastError = "upstream_unavailable";

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetcher(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        lastError = redactSecret(`upstream_http_${response.status}`, apiKey);
        continue;
      }
      const parsed = JSON.parse(text) as { data?: Array<Record<string, unknown>> };
      const models = Array.isArray(parsed.data) ? parsed.data : [];
      return {
        ok: true,
        models: models.map((row) => parseUpstreamCatalogRow(row)),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "upstream_unavailable";
      lastError = redactSecret(message, apiKey);
    } finally {
      clearTimeout(timer);
    }
  }

  if (lastError.includes(apiKey)) {
    return { ok: false, error: "upstream_unavailable" };
  }
  return { ok: false, error: "upstream_unavailable" };
}

export function summarizeBulk(items: BulkItemResult[]): {
  success: number;
  skipped: number;
  failed: number;
} {
  return {
    success: items.filter((row) => row.status === "success").length,
    skipped: items.filter((row) => row.status === "skipped").length,
    failed: items.filter((row) => row.status === "failed").length,
  };
}
