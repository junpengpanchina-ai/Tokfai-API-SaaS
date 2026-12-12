/**
 * Browser-side Admin API client (tokfai.com/admin → api.tokfai.com/admin/*).
 *
 * Always reads a fresh Supabase access token from the browser session.
 * Never relies on window globals or manually parsed cookies.
 */

import { getDmitBaseUrl } from "@/lib/dmit/client";
import { createClient } from "@/lib/supabase/client";

export const ADMIN_SESSION_EXPIRED = "登录状态失效，请重新登录";

export type AdminMe = {
  is_admin: boolean;
  email: string | null;
  user_id: string;
  admin_user_id: string | null;
  status: "active" | null;
  auth_source: string | null;
};

export type AdminCreditAdjustPurpose =
  | "public_beta_invite"
  | "manual_topup"
  | "customer_compensation"
  | "correction"
  | "offline_payment"
  /** @deprecated prefer correction */
  | "manual_deduct"
  /** @deprecated prefer offline_payment */
  | "offline_payment_topup";

export type AdminCreditsAdjustBody = {
  user_id: string;
  direction: "add" | "deduct";
  amount: number;
  reason: string;
  purpose?: AdminCreditAdjustPurpose;
};

export type AdminCreditsAdjustSuccess = {
  ok: true;
  user_id: string;
  direction: "add" | "deduct";
  amount: number;
  delta: number;
  balance_before: number;
  balance_after: number;
  ledger_id: string;
  request_id: string;
  /** @deprecated prefer balance_before */
  previous_credits: number;
  /** @deprecated prefer balance_after */
  credits: number;
  reason: string;
  reference_id: string;
  /** @deprecated prefer ledger_id */
  credit_ledger_id: string;
  admin_audit_log_id: string | null;
  purpose?: AdminCreditAdjustPurpose | null;
  idempotent_replay?: boolean;
};

export type AdminCreditsAdjustErrorBody = {
  error?: string;
  current_credits?: number;
  requested_amount?: number;
  idempotent_replay?: boolean;
  request_id?: string;
};

export type AdminModelStatus =
  | "available"
  | "hidden"
  | "disabled"
  | "coming_soon"
  | "archived";

export type AdminModelListItem = {
  id: string;
  display_name: string | null;
  provider: string | null;
  model_type: string | null;
  enabled: boolean | null;
  visible: boolean | null;
  status: AdminModelStatus;
  sort_order: number | null;
  billing_type: string | null;
  input_credits_per_million_tokens: number | null;
  output_credits_per_million_tokens: number | null;
  image_credits_per_generation: number | null;
  upstream_cost_note: string | null;
  markup_ratio: number | null;
  pricing_enabled: boolean | null;
  pricing_visible: boolean | null;
  updated_at: string | null;
};

export type AdminModelCreateBody = {
  id: string;
  display_name: string;
  provider?: string;
  model_type: "chat" | "image" | "video" | "other";
  enabled?: boolean;
  visible?: boolean;
  sort_order?: number;
  billing_type?: "chat" | "image";
  input_credits_per_million_tokens?: number;
  output_credits_per_million_tokens?: number;
  image_credits_per_generation?: number;
  upstream_cost_note?: string | null;
  markup_ratio?: number;
  pricing_enabled?: boolean;
  pricing_visible?: boolean;
};

export type AdminModelUpdateBody = Partial<AdminModelCreateBody> & {
  action?: "restore";
};

export type AdminRechargePlanListItem = {
  id: string;
  name: string;
  amount_cents: number;
  base_credits: number;
  bonus_credits: number;
  credits: number;
  stripe_product_id?: string | null;
  stripe_price_id: string | null;
  enabled: boolean;
  visible: boolean;
  sort_order: number;
  badge: string | null;
  description: string | null;
  archived_at: string | null;
  updated_at: string | null;
};

/** POST /admin/recharge-plans — must match DMIT RechargePlanCreateSchema. */
export type AdminRechargePlanCreateBody = {
  id: string;
  name: string;
  /** Price in yuan (e.g. 49.9). DMIT converts to amount_cents server-side. */
  amount_yuan: number;
  base_credits: number;
  bonus_credits?: number;
  description?: string | null;
  /** When false, Stripe product/price are not provisioned on create. */
  enabled?: boolean;
  visible?: boolean;
  sort_order?: number;
  badge?: string | null;
};

export type AdminRechargePlanUpdateBody = {
  name?: string;
  amount_yuan?: number;
  base_credits?: number;
  bonus_credits?: number;
  description?: string | null;
  enabled?: boolean;
  visible?: boolean;
  sort_order?: number;
  badge?: string | null;
};

export type AdminRechargePlanDuplicateBody = {
  new_id?: string;
};

export type AdminDashboardRecentOrder = {
  id: string;
  email: string | null;
  plan_label: string | null;
  amount_cents: number | null;
  status: string;
  created_at: string;
};

export type AdminDashboardRecentUser = {
  id: string;
  email: string | null;
  created_at: string;
};

export type AdminDashboardSparklinePoint = {
  date: string;
  count: number;
};

export type AdminDashboardModelTopRow = {
  model: string;
  request_count: number;
};

export type AdminDashboardTopUserRow = {
  user_id: string;
  email: string | null;
  credits_charged: number;
  request_count: number;
};

export type AdminDashboardBalanceUserRow = {
  user_id: string;
  email: string | null;
  credits_balance: number;
};

export type AdminDashboardRecentError = {
  id: string;
  request_id: string | null;
  route?: string | null;
  model: string | null;
  status: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
};

/** P983/P984 — recent request billing + routing evidence (masked key only). */
export type AdminDashboardRecentRequest = {
  id: string;
  created_at: string;
  masked_api_key: string | null;
  requested_model: string | null;
  resolved_model: string | null;
  attempted_models?: string[] | null;
  fallback_attempts?: number | null;
  routing_strategy?: string | null;
  fallback_reason?: string | null;
  latency_ms?: number | null;
  route: string | null;
  /** P1084 */
  client_route?: string | null;
  upstream_route?: string | null;
  wire_api?: string | null;
  billing_token_schema?: string | null;
  status: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  credits_charged: number | null;
  error_code: string | null;
  request_id: string | null;
  billing_status: string | null;
};

export type AdminDashboardSummary = {
  total_users: number | null;
  admin_user_count: number | null;
  today_new_users: number | null;
  last_7d_new_users: number | null;
  last_30d_new_users: number | null;
  user_source: "profiles" | "admin_users";
  total_credit_orders: number | null;
  paid_orders: number | null;
  pending_orders: number | null;
  total_recharge_amount_cents: number;
  total_requests: number | null;
  successful_requests: number | null;
  failed_requests: number | null;
  has_token_data: boolean;
  total_input_tokens: number | null;
  total_output_tokens: number | null;
  total_tokens: number | null;
  total_usage_credits: number | null;
  recent_orders: AdminDashboardRecentOrder[];
  recent_users: AdminDashboardRecentUser[];

  today_requests: number | null;
  today_successful_requests?: number | null;
  today_failed_requests?: number | null;
  today_not_billable_failures?: number | null;
  today_credits_consumed: number | null;
  last_7d_requests?: number | null;
  last_7d_credits_consumed?: number | null;
  today_revenue_cents: number;
  active_users_7d: number | null;
  total_api_keys: number | null;
  error_rate_percent: number | null;
  request_sparkline_7d: AdminDashboardSparklinePoint[];
  model_top_10: AdminDashboardModelTopRow[];
  top_users_7d?: AdminDashboardTopUserRow[];
  low_balance_users?: AdminDashboardBalanceUserRow[];
  high_consumption_users_7d?: AdminDashboardTopUserRow[];
  recent_errors: AdminDashboardRecentError[];
  recent_requests?: AdminDashboardRecentRequest[];

  total_balance_credits?: number | null;
  chat_credits_consumed?: number | null;
  image_credits_consumed?: number | null;
  money_bag_risks?: {
    bad_billing_failures: number | null;
    provider_success_unpaid: number | null;
    charged_missing_url: number | null;
    missing_url_success: number | null;
    stale_timeout_pending: number | null;
    image_task_timeout?: number | null;
    too_many_requests?: number | null;
  };
  recent_image_tasks?: Array<{
    id: string;
    request_id: string | null;
    model: string | null;
    status: string | null;
    billing_status: string | null;
    credits_charged: number | null;
    error_code: string | null;
    created_at: string;
  }>;

  updated_at: string;
};

export type AdminApiKeyRow = {
  id: string;
  user_id: string;
  owner_email: string | null;
  name: string;
  prefix: string;
  status: "active" | "revoked";
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  total_usage: number;
};

export type AdminApiKeyMutationResult = {
  id: string;
  user_id: string;
  name: string;
  prefix: string;
  status: "active" | "revoked";
  revoked_at: string | null;
};

export type AdminChannelRow = {
  id: string;
  provider_name: string;
  /** Always empty in list responses — use base_url_masked. */
  base_url: string;
  base_url_masked?: string;
  status: "active" | "disabled";
  priority: number;
  weight: number;
  timeout_ms: number | null;
  success_rate: number | null;
  last_error: string | null;
  enabled: boolean;
  modalities: Array<"chat" | "image" | "audio_transcription">;
  capability?: "chat_image" | "audio_transcription";
  provider?:
    | "groq_whisper_compatible"
    | "grsai_whisper_compatible"
    | "openai_compatible"
    | "self_hosted_whisper"
    | null;
  default_model?: string | null;
  api_key_set?: boolean;
  /** Masked hint only — never the full upstream secret. */
  api_key_masked?: string | null;
  /** Whether Whisper STT endpoint is known/confirmed for this provider. */
  stt_endpoint_known?: boolean | null;
  /** Experimental / unverified STT capability (e.g. GrsAI without confirmed endpoint). */
  stt_experimental?: boolean | null;
  updated_at?: string | null;
};

export type AdminSttProvider =
  | "groq_whisper_compatible"
  | "grsai_whisper_compatible"
  | "openai_compatible"
  | "self_hosted_whisper";

export type AdminSttChannelCreateBody = {
  capability: "audio_transcription";
  provider: AdminSttProvider;
  name?: string;
  base_url: string;
  /** Required for cloud STT; optional for self_hosted_whisper. */
  api_key?: string;
  default_model?: string;
  enabled?: boolean;
  priority?: number;
  weight?: number;
  timeout_ms?: number;
};

export type AdminSttChannelUpdateBody = {
  enabled?: boolean;
  status?: "active" | "disabled";
  priority?: number;
  weight?: number;
  base_url?: string;
  /** Omit or empty to keep existing secret. */
  api_key?: string;
  default_model?: string;
  provider?: AdminSttProvider;
  name?: string;
  timeout_ms?: number;
};

export type AdminSttChannelTestResult = {
  ok: boolean;
  channel_id: string;
  provider?: string;
  model?: string;
  base_host?: string | null;
  upstream_status: number | null;
  latency_ms: number | null;
  error_class: string | null;
  code?: string | null;
  message: string;
  transcript_chars?: number;
  textPreview?: string;
  upstreamStatus?: number | null;
  latencyMs?: number | null;
  baseHost?: string | null;
};

export function createAdminChannelIdempotencyKey(): string {
  const random = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  return `admin-channel-${Date.now()}-${random}`;
}

export async function fetchAdminChannels(): Promise<AdminChannelRow[]> {
  const res = await fetchAdminApi<{ data?: AdminChannelRow[] }>("/admin/channels");
  return Array.isArray(res.data) ? res.data : [];
}

export async function createAdminSttChannel(
  body: AdminSttChannelCreateBody,
  idempotencyKey?: string
): Promise<AdminChannelRow> {
  const res = await fetchAdminApi<{ data: AdminChannelRow }>("/admin/channels", {
    method: "POST",
    json: body,
    idempotencyKey: idempotencyKey ?? createAdminChannelIdempotencyKey(),
  });
  return res.data;
}

export async function updateAdminChannel(
  id: string,
  body: AdminSttChannelUpdateBody,
  idempotencyKey?: string
): Promise<AdminChannelRow> {
  const res = await fetchAdminApi<{ data: AdminChannelRow }>(
    `/admin/channels/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      json: body,
      idempotencyKey: idempotencyKey ?? createAdminChannelIdempotencyKey(),
    }
  );
  return res.data;
}

export async function testAdminSttChannel(
  id: string,
  idempotencyKey?: string
): Promise<AdminSttChannelTestResult> {
  const res = await fetchAdminApi<{ data: AdminSttChannelTestResult }>(
    `/admin/channels/${encodeURIComponent(id)}/test`,
    {
      method: "POST",
      json: {},
      idempotencyKey: idempotencyKey ?? createAdminChannelIdempotencyKey(),
    }
  );
  return res.data;
}

export type AdminPricingRow = {
  model_id: string;
  display_name: string | null;
  provider: string | null;
  modality: string | null;
  input_price: number | null;
  output_price: number | null;
  image_price: number | null;
  credits_multiplier: number | null;
  minimum_charge: number | null;
  effective_status: "active" | "disabled" | "archived";
};

/** PATCH /admin/pricing/:modelId — canonical field names (aliases also accepted by DMIT). */
export type AdminPricingUpdateBody = {
  input_credits_per_million_tokens?: number;
  output_credits_per_million_tokens?: number;
  image_credits_per_generation?: number;
  markup_ratio?: number;
  /** Soft list/unlist via models.enabled + models.visible (never hard-delete). */
  action?: "list" | "unlist";
  status?: "available" | "disabled" | "coming_soon" | "archived";
};

export type AdminErrorLogRow = {
  id: string;
  request_id: string | null;
  route: string | null;
  user_id: string;
  email: string | null;
  model: string | null;
  status: string | null;
  code: string | null;
  message: string | null;
  upstream_status: number | null;
  latency_ms: number | null;
  created_at: string;
};

export type AdminSettingsView = {
  site_name: string;
  default_signup_credits: number | null;
  api_base_url: string;
  payments_enabled: boolean;
  registration_enabled: boolean;
  maintenance_mode: boolean;
  updated_at: string;
};

export async function fetchAdminDashboardSummary(): Promise<{
  summary: AdminDashboardSummary;
  warnings: string[];
}> {
  const res = await fetchAdminApi<{
    data: AdminDashboardSummary;
    warnings?: string[];
  }>("/admin/dashboard-summary");
  return {
    summary: res.data,
    warnings: Array.isArray(res.warnings) ? res.warnings : [],
  };
}

export type AdminCreditOrderListItem = {
  id: string;
  created_at: string;
  email: string | null;
  package_code: string | null;
  plan_id: string;
  amount_cents: number | null;
  currency: string;
  status: string;
  stripe_checkout_session_id: string | null;
  stripe_payment_intent_id: string | null;
  updated_at: string;
};

export type AdminCreditOrdersQuery = {
  email?: string;
  status?: string;
  package_code?: string;
};

export class AdminApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly body: unknown;
  readonly detail?: unknown;
  readonly requestId: string | null;

  constructor(args: {
    status: number;
    message: string;
    code?: string;
    body?: unknown;
    detail?: unknown;
    requestId?: string | null;
  }) {
    super(args.message);
    this.name = "AdminApiError";
    this.status = args.status;
    this.code = args.code;
    this.body = args.body;
    this.detail = args.detail;
    this.requestId = args.requestId ?? null;
  }

  get isSessionExpired(): boolean {
    return this.code === "missing_access_token" || this.status === 401;
  }
}

export type AdminFetchOptions = Omit<RequestInit, "body"> & {
  json?: unknown;
  idempotencyKey?: string;
};

export async function getAdminAccessToken(): Promise<string | null> {
  const supabase = createClient();
  if (!supabase) {
    return null;
  }
  const {
    data: { session },
  } = await supabase.auth.getSession();
  return session?.access_token ?? null;
}

export async function fetchAdminApi<T>(
  path: string,
  options: AdminFetchOptions = {}
): Promise<T> {
  const token = await getAdminAccessToken();
  if (!token) {
    throw new AdminApiError({
      status: 401,
      message: ADMIN_SESSION_EXPIRED,
      code: "missing_access_token",
    });
  }

  const {
    json,
    idempotencyKey,
    headers: extraHeaders,
    credentials: _credentials,
    ...init
  } = options;

  const url = path.startsWith("http")
    ? path
    : `${getDmitBaseUrl()}${path.startsWith("/") ? path : `/${path}`}`;

  const headers = new Headers(extraHeaders);
  headers.set("Authorization", `Bearer ${token}`);
  headers.set("Content-Type", "application/json");

  if (idempotencyKey) {
    headers.set("Idempotency-Key", idempotencyKey);
  }

  let body: BodyInit | undefined;
  if (json !== undefined) {
    body = JSON.stringify(json);
  }

  const res = await fetch(url, {
    ...init,
    headers,
    body,
    credentials: "omit",
  });

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  const parsed = parseJson(text);

  if (!res.ok) {
    throw toAdminApiError(
      res.status,
      parsed,
      res.headers.get("x-request-id")
    );
  }

  return parsed as T;
}

export async function fetchAdminMe(): Promise<AdminMe> {
  const res = await fetchAdminApi<{ data: AdminMe }>("/admin/me");
  return res.data;
}

export function createAdminAdjustIdempotencyKey(
  userId: string,
  direction: "add" | "deduct",
  amount?: number
): string {
  const amt = amount != null && Number.isFinite(amount) ? String(amount) : "x";
  return `admin-adjust:${userId}:${direction}:${amt}:${Date.now()}`;
}

export async function adjustAdminCredits(
  body: AdminCreditsAdjustBody,
  idempotencyKey?: string
): Promise<AdminCreditsAdjustSuccess> {
  return fetchAdminApi<AdminCreditsAdjustSuccess>("/admin/credits/adjust", {
    method: "POST",
    json: body,
    idempotencyKey:
      idempotencyKey ??
      createAdminAdjustIdempotencyKey(body.user_id, body.direction, body.amount),
  });
}

export type AdminUserSummary = {
  id: string;
  email: string | null;
  credits_balance: number;
  total_credits_purchased: number;
  total_credits_used: number;
  created_at: string | null;
  updated_at: string | null;
  key_count?: number;
  last_used_at?: string | null;
};

export async function fetchAdminUsers(
  email?: string
): Promise<AdminUserSummary[]> {
  const params = new URLSearchParams();
  if (email?.trim()) params.set("email", email.trim());
  const qs = params.toString();
  const res = await fetchAdminApi<{ data?: AdminUserSummary[] }>(
    `/admin/users${qs ? `?${qs}` : ""}`
  );
  return Array.isArray(res.data) ? res.data : [];
}

export type AdminModelListQuery = {
  page?: number;
  limit?: number;
  search?: string;
  model_type?: string;
  status?: string;
  enabled?: boolean;
  visible?: boolean;
  provider?: string;
};

export type AdminModelListPage = {
  data: AdminModelListItem[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    page_count: number;
  };
};

export async function fetchAdminModels(
  query: AdminModelListQuery = {},
  init?: { signal?: AbortSignal }
): Promise<AdminModelListPage> {
  const params = new URLSearchParams();
  params.set("page", String(query.page ?? 1));
  params.set("limit", String(query.limit ?? 50));
  if (query.search?.trim()) params.set("search", query.search.trim());
  if (query.model_type && query.model_type !== "all") {
    params.set("model_type", query.model_type);
  }
  if (query.status && query.status !== "all") params.set("status", query.status);
  if (typeof query.enabled === "boolean") params.set("enabled", String(query.enabled));
  if (typeof query.visible === "boolean") params.set("visible", String(query.visible));
  if (query.provider?.trim()) params.set("provider", query.provider.trim());
  const res = await fetchAdminApi<AdminModelListPage>(`/admin/models?${params.toString()}`, {
    signal: init?.signal,
  });
  return {
    data: Array.isArray(res.data) ? res.data : [],
    pagination: res.pagination ?? {
      page: query.page ?? 1,
      limit: query.limit ?? 50,
      total: Array.isArray(res.data) ? res.data.length : 0,
      page_count: 1,
    },
  };
}

export async function createAdminModel(
  body: AdminModelCreateBody
): Promise<AdminModelListItem> {
  const res = await fetchAdminApi<{ data: AdminModelListItem }>("/admin/models", {
    method: "POST",
    json: body,
  });
  return res.data;
}

export async function updateAdminModel(
  id: string,
  body: AdminModelUpdateBody
): Promise<AdminModelListItem> {
  const res = await fetchAdminApi<{ data: AdminModelListItem }>(
    `/admin/models/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      json: body,
    }
  );
  return res.data;
}

export async function archiveAdminModel(id: string): Promise<{
  model: AdminModelListItem;
  usage_log_count: number;
  archived: boolean;
}> {
  const res = await fetchAdminApi<{
    data: {
      model: AdminModelListItem;
      usage_log_count: number;
      archived: boolean;
    };
  }>(`/admin/models/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  return res.data;
}

export async function restoreAdminModel(id: string): Promise<AdminModelListItem> {
  const res = await fetchAdminApi<{ data: AdminModelListItem }>(
    `/admin/models/${encodeURIComponent(id)}/restore`,
    {
      method: "POST",
      json: {},
    }
  );
  return res.data;
}

export type SyncCatalogResult = {
  insertedModels: string[];
  insertedPricing: string[];
  skipped: string[];
};

export async function syncAdminCatalog(): Promise<SyncCatalogResult> {
  const res = await fetchAdminApi<{ data: SyncCatalogResult }>(
    "/admin/models/sync-catalog",
    {
      method: "POST",
      json: {},
    }
  );
  return res.data;
}

export type AdminBulkItemResult = {
  id: string;
  status: "success" | "skipped" | "failed";
  reason: string;
};

export type AdminBulkResult = {
  dry_run: boolean;
  action: string;
  items: AdminBulkItemResult[];
  success: number;
  skipped: number;
  failed: number;
};

export async function bulkAdminModelAction(body: {
  action: "import" | "publish" | "unlist" | "disable" | "archive" | "restore";
  ids: string[];
  models?: Array<{ id: string; display_name?: string; model_type?: string; provider?: string }>;
  dry_run?: boolean;
  idempotency_key: string;
}): Promise<AdminBulkResult> {
  const path =
    body.action === "import" ? "/admin/models/bulk-import" : "/admin/models/bulk-action";
  const res = await fetchAdminApi<{ data: AdminBulkResult }>(path, {
    method: "POST",
    json: body,
  });
  return res.data;
}

export type UpstreamPreviewItem = {
  id: string;
  diff: "upstream_only" | "existing" | "changed" | "local_only" | "invalid";
  reason?: string;
  display_name?: string | null;
  owned_by?: string | null;
  model_type?: "chat" | "image" | "video" | "other" | null;
};

export type UpstreamPreviewCounts = Record<UpstreamPreviewItem["diff"], number>;

export async function fetchUpstreamModelPreview(): Promise<{
  counts: UpstreamPreviewCounts;
  items: UpstreamPreviewItem[];
}> {
  const res = await fetchAdminApi<{
    data: { counts?: Partial<UpstreamPreviewCounts>; items?: UpstreamPreviewItem[] };
  }>("/admin/models/upstream-preview?provider=grsai");
  const counts = res.data?.counts ?? {};
  return {
    counts: {
      upstream_only: counts.upstream_only ?? 0,
      existing: counts.existing ?? 0,
      changed: counts.changed ?? 0,
      local_only: counts.local_only ?? 0,
      invalid: counts.invalid ?? 0,
    },
    items: Array.isArray(res.data?.items) ? res.data.items : [],
  };
}

export async function fetchAdminPricing(): Promise<AdminPricingRow[]> {
  const res = await fetchAdminApi<{ data?: AdminPricingRow[] }>("/admin/pricing");
  return Array.isArray(res.data) ? res.data : [];
}

export type AdminMarginComponent = {
  key: "input" | "output" | "cached" | "image" | "video";
  unit:
    | "rmb_per_million_tokens"
    | "rmb_per_generation"
    | "rmb_per_second"
    | "rmb_per_request"
    | "unspecified";
  retail_rmb: number | null;
  cost_rmb: number | null;
  margin_rmb: number | null;
  margin_rate: number | null;
  cost_pending: boolean;
  price_missing: boolean;
  zero_price: boolean;
  negative: boolean;
  unit_mismatch: boolean;
};

export type AdminMarginQuote = {
  model_id: string;
  display_name: string | null;
  model_type: string | null;
  family: "chat" | "image" | "video" | "unclassified";
  unclassified: boolean;
  cost_effective_from: string | null;
  cost_source: "manual" | "invoice" | "provider_statement" | null;
  components: AdminMarginComponent[];
};

export type AdminMarginPurchase = {
  id: string;
  provider: "grsai";
  paid_rmb: number;
  upstream_credits: number;
  payment_fee_rmb: number;
  fx_loss_rmb: number;
  total_cost_rmb: number;
  unit_credit_cost_rmb: number;
  purchased_at: string;
  note: string | null;
  voucher_ref: string | null;
  created_at: string;
};

export type AdminMarginDashboard = {
  summary: {
    provider: "grsai";
    cumulative_purchase_rmb: number;
    weighted_unit_cost_rmb: number | null;
    models_with_cost: number;
    models_cost_pending: number;
    negative_margin_models: number;
    economics_scope: "unit";
    revenue_rmb: null;
  };
  purchases: AdminMarginPurchase[];
  quotes: AdminMarginQuote[];
};

export async function fetchAdminMargin(): Promise<AdminMarginDashboard> {
  const res = await fetchAdminApi<{ data: AdminMarginDashboard }>("/admin/margin");
  return res.data;
}

export async function createAdminMarginPurchase(
  body: {
    paid_rmb: number;
    upstream_credits: number;
    payment_fee_rmb: number;
    fx_loss_rmb: number;
    purchased_at: string;
    note?: string;
    voucher_ref?: string;
  },
  idempotencyKey: string
): Promise<AdminMarginPurchase> {
  const res = await fetchAdminApi<{ data: AdminMarginPurchase }>("/admin/margin/purchases", {
    method: "POST",
    json: { ...body, provider: "grsai" },
    idempotencyKey,
  });
  return res.data;
}

export async function createAdminMarginCost(
  body: Record<string, unknown>,
  idempotencyKey: string
): Promise<unknown> {
  const res = await fetchAdminApi<{ data: unknown }>("/admin/margin/costs", {
    method: "POST",
    json: body,
    idempotencyKey,
  });
  return res.data;
}

export async function updateAdminPricing(
  modelId: string,
  body: AdminPricingUpdateBody
): Promise<AdminPricingRow> {
  const res = await fetchAdminApi<{ data: AdminPricingRow }>(
    `/admin/pricing/${encodeURIComponent(modelId)}`,
    {
      method: "PATCH",
      json: body,
    }
  );
  return res.data;
}

export function createAdminRechargePlanIdempotencyKey(): string {
  const random = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  return `admin-recharge-plan-${Date.now()}-${random}`;
}

export async function fetchAdminRechargePlans(args?: {
  includeArchived?: boolean;
}): Promise<AdminRechargePlanListItem[]> {
  const query =
    args?.includeArchived === true ? "?include_archived=true" : "";
  const res = await fetchAdminApi<{ data?: AdminRechargePlanListItem[] }>(
    `/admin/recharge-plans${query}`
  );
  return Array.isArray(res.data) ? res.data : [];
}

export async function createAdminRechargePlan(
  body: AdminRechargePlanCreateBody,
  idempotencyKey?: string
): Promise<AdminRechargePlanListItem> {
  const res = await fetchAdminApi<{ data: AdminRechargePlanListItem }>(
    "/admin/recharge-plans",
    {
      method: "POST",
      json: body,
      idempotencyKey:
        idempotencyKey ?? createAdminRechargePlanIdempotencyKey(),
    }
  );
  return res.data;
}

export async function updateAdminRechargePlan(
  id: string,
  body: AdminRechargePlanUpdateBody,
  idempotencyKey?: string
): Promise<AdminRechargePlanListItem> {
  const res = await fetchAdminApi<{ data: AdminRechargePlanListItem }>(
    `/admin/recharge-plans/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      json: body,
      idempotencyKey:
        idempotencyKey ?? createAdminRechargePlanIdempotencyKey(),
    }
  );
  return res.data;
}

export async function duplicateAdminRechargePlan(
  id: string,
  body: AdminRechargePlanDuplicateBody = {},
  idempotencyKey?: string
): Promise<{
  plan: AdminRechargePlanListItem;
  source_plan_id: string;
}> {
  const res = await fetchAdminApi<{
    data: {
      plan: AdminRechargePlanListItem;
      source_plan_id: string;
    };
  }>(`/admin/recharge-plans/${encodeURIComponent(id)}/duplicate`, {
    method: "POST",
    json: body,
    idempotencyKey: idempotencyKey ?? createAdminRechargePlanIdempotencyKey(),
  });
  return res.data;
}

export async function archiveAdminRechargePlan(id: string): Promise<{
  plan: AdminRechargePlanListItem;
  archived: boolean;
}> {
  const res = await fetchAdminApi<{
    data: {
      plan: AdminRechargePlanListItem;
      archived: boolean;
    };
  }>(`/admin/recharge-plans/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  return res.data;
}

export async function restoreAdminRechargePlan(
  id: string
): Promise<AdminRechargePlanListItem> {
  const res = await fetchAdminApi<{ data: AdminRechargePlanListItem }>(
    `/admin/recharge-plans/${encodeURIComponent(id)}/restore`,
    {
      method: "POST",
      json: {},
    }
  );
  return res.data;
}

function buildAdminCreditOrdersQuery(
  filters: AdminCreditOrdersQuery = {}
): string {
  const params = new URLSearchParams();
  const email = filters.email?.trim();
  const status = filters.status?.trim();
  const packageCode = filters.package_code?.trim();

  if (email) params.set("email", email);
  if (status && status !== "all") params.set("status", status);
  if (packageCode) params.set("package_code", packageCode);

  const query = params.toString();
  return query ? `?${query}` : "";
}

export async function revokeAdminApiKey(
  id: string
): Promise<AdminApiKeyMutationResult> {
  const res = await fetchAdminApi<{ data: AdminApiKeyMutationResult }>(
    `/admin/api-keys/${encodeURIComponent(id)}/revoke`,
    {
      method: "POST",
      json: {},
    }
  );
  return res.data;
}

export async function restoreAdminApiKey(
  id: string
): Promise<AdminApiKeyMutationResult> {
  const res = await fetchAdminApi<{ data: AdminApiKeyMutationResult }>(
    `/admin/api-keys/${encodeURIComponent(id)}/restore`,
    {
      method: "POST",
      json: {},
    }
  );
  return res.data;
}

export async function fetchAdminCreditOrders(
  filters: AdminCreditOrdersQuery = {}
): Promise<AdminCreditOrderListItem[]> {
  const res = await fetchAdminApi<{ data?: AdminCreditOrderListItem[] }>(
    `/admin/credit-orders${buildAdminCreditOrdersQuery(filters)}`
  );
  return Array.isArray(res.data) ? res.data : [];
}

export type AdminAnnouncementType =
  | "notice"
  | "maintenance"
  | "billing"
  | "model"
  | "promotion"
  | "docs";

export type AdminAnnouncementListItem = {
  id: string;
  title: string;
  slug: string | null;
  summary: string | null;
  content: string;
  type: AdminAnnouncementType;
  priority: number;
  enabled: boolean;
  pinned: boolean;
  visible_from: string | null;
  visible_until: string | null;
  created_at: string;
  updated_at: string;
};

export type AdminAnnouncementCreateBody = {
  title: string;
  slug?: string;
  summary?: string | null;
  content: string;
  type?: AdminAnnouncementType;
  priority?: number;
  enabled?: boolean;
  pinned?: boolean;
  visible_from?: string | null;
  visible_until?: string | null;
};

export type AdminAnnouncementUpdateBody = Partial<AdminAnnouncementCreateBody>;

export function createAdminAnnouncementIdempotencyKey(): string {
  const random = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  return `admin-announcement-${Date.now()}-${random}`;
}

export async function fetchAdminAnnouncements(): Promise<
  AdminAnnouncementListItem[]
> {
  const res = await fetchAdminApi<{ data?: AdminAnnouncementListItem[] }>(
    "/admin/announcements"
  );
  return Array.isArray(res.data) ? res.data : [];
}

export async function createAdminAnnouncement(
  body: AdminAnnouncementCreateBody,
  idempotencyKey?: string
): Promise<AdminAnnouncementListItem> {
  const res = await fetchAdminApi<{ data: AdminAnnouncementListItem }>(
    "/admin/announcements",
    {
      method: "POST",
      json: body,
      idempotencyKey:
        idempotencyKey ?? createAdminAnnouncementIdempotencyKey(),
    }
  );
  return res.data;
}

export async function updateAdminAnnouncement(
  id: string,
  body: AdminAnnouncementUpdateBody,
  idempotencyKey?: string
): Promise<AdminAnnouncementListItem> {
  const res = await fetchAdminApi<{ data: AdminAnnouncementListItem }>(
    `/admin/announcements/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      json: body,
      idempotencyKey:
        idempotencyKey ?? createAdminAnnouncementIdempotencyKey(),
    }
  );
  return res.data;
}

function parseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function toAdminApiError(
  status: number,
  body: unknown,
  requestId?: string | null
): AdminApiError {
  let message = `Admin request failed (HTTP ${status}).`;
  let code: string | undefined;
  let detail: unknown;

  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const maybeError = record.error;
    if (typeof maybeError === "string") {
      code = maybeError;
      message = maybeError;
    } else if (maybeError && typeof maybeError === "object") {
      const err = maybeError as {
        message?: unknown;
        code?: unknown;
        detail?: unknown;
      };
      if (typeof err.message === "string") message = err.message;
      if (typeof err.code === "string") code = err.code;
      if (err.detail !== undefined) detail = err.detail;
    }
    if (typeof record.code === "string" && !code) {
      code = record.code;
    }
  } else if (typeof body === "string" && body.trim()) {
    message = body;
  }

  return new AdminApiError({
    status,
    message,
    code,
    body,
    detail,
    requestId: requestId ?? null,
  });
}

// ---------------------------------------------------------------------------
// Tenants / 分站
// ---------------------------------------------------------------------------

export type AdminTenantListItem = {
  id: string;
  name: string;
  slug: string;
  status: "active" | "disabled";
  logo_url: string | null;
  primary_domain: string | null;
  default_locale: string;
  base_price_multiplier: number;
  created_at: string;
  updated_at: string;
};

export type AdminTenantDomain = {
  id: string;
  tenant_id: string;
  domain: string;
  domain_type: "tokfai_subdomain" | "custom_domain";
  status: "pending" | "active" | "disabled";
  ssl_status: "pending" | "active" | "failed";
  dns_status: "pending" | "active" | "failed";
  created_at: string;
  updated_at: string;
  dns_instructions?: {
    cname_target: string;
    record_type: string;
    note: string;
  };
};

export type AdminTenantDetail = {
  tenant: AdminTenantListItem;
  domains: AdminTenantDomain[];
  model_settings: Array<{
    id: string;
    model_id: string;
    enabled: boolean;
  }>;
  pricing_rules: Array<{
    id: string;
    model_id: string;
    price_multiplier: number;
  }>;
  admins: Array<{
    id: string;
    email: string;
    user_id: string | null;
    status: string;
  }>;
  dns: { cname_target: string; note: string };
};

export type AdminTenantEconomics = {
  usage_requests: number;
  usage_credits_charged: number;
  paid_order_credits: number;
  paid_order_amount_cents: number;
  base_price_multiplier: number;
  estimated_cost_credits: number;
  estimated_gross_margin_credits: number;
  note: string;
};

export async function fetchAdminTenants(): Promise<AdminTenantListItem[]> {
  const res = await fetchAdminApi<{ data?: AdminTenantListItem[] }>(
    "/admin/tenants"
  );
  return Array.isArray(res.data) ? res.data : [];
}

export async function fetchAdminTenant(
  id: string
): Promise<AdminTenantDetail> {
  const res = await fetchAdminApi<{ data: AdminTenantDetail }>(
    `/admin/tenants/${encodeURIComponent(id)}`
  );
  return res.data;
}

export async function createAdminTenant(body: {
  name: string;
  slug: string;
  base_price_multiplier?: number;
  logo_url?: string | null;
  default_locale?: string;
}): Promise<AdminTenantDetail> {
  const res = await fetchAdminApi<{ data: AdminTenantDetail }>(
    "/admin/tenants",
    { method: "POST", json: body }
  );
  return res.data;
}

export async function updateAdminTenant(
  id: string,
  body: Partial<{
    name: string;
    status: "active" | "disabled";
    logo_url: string | null;
    primary_domain: string | null;
    default_locale: string;
    base_price_multiplier: number;
  }>
): Promise<AdminTenantDetail> {
  const res = await fetchAdminApi<{ data: AdminTenantDetail }>(
    `/admin/tenants/${encodeURIComponent(id)}`,
    { method: "PATCH", json: body }
  );
  return res.data;
}

export async function addAdminTenantDomain(
  tenantId: string,
  body: {
    domain: string;
    domain_type: "tokfai_subdomain" | "custom_domain";
    status?: "pending" | "active" | "disabled";
  }
): Promise<AdminTenantDomain> {
  const res = await fetchAdminApi<{ data: AdminTenantDomain }>(
    `/admin/tenants/${encodeURIComponent(tenantId)}/domains`,
    { method: "POST", json: body }
  );
  return res.data;
}

export async function updateAdminTenantDomain(
  tenantId: string,
  domainId: string,
  body: Partial<{
    status: "pending" | "active" | "disabled";
    ssl_status: "pending" | "active" | "failed";
    dns_status: "pending" | "active" | "failed";
  }>
): Promise<AdminTenantDomain> {
  const res = await fetchAdminApi<{ data: AdminTenantDomain }>(
    `/admin/tenants/${encodeURIComponent(tenantId)}/domains/${encodeURIComponent(domainId)}`,
    { method: "PATCH", json: body }
  );
  return res.data;
}

export async function upsertAdminTenantModelSetting(
  tenantId: string,
  body: { model_id: string; enabled: boolean }
) {
  const res = await fetchAdminApi<{ data: unknown }>(
    `/admin/tenants/${encodeURIComponent(tenantId)}/model-settings`,
    { method: "PUT", json: body }
  );
  return res.data;
}

export async function upsertAdminTenantPricingRule(
  tenantId: string,
  body: { model_id: string; price_multiplier: number }
) {
  const res = await fetchAdminApi<{ data: unknown }>(
    `/admin/tenants/${encodeURIComponent(tenantId)}/pricing-rules`,
    { method: "PUT", json: body }
  );
  return res.data;
}

export async function addAdminTenantAdminUser(
  tenantId: string,
  body: { email: string; status?: "active" | "disabled" }
) {
  const res = await fetchAdminApi<{ data: unknown }>(
    `/admin/tenants/${encodeURIComponent(tenantId)}/admins`,
    { method: "POST", json: body }
  );
  return res.data;
}

export async function removeAdminTenantAdminUser(
  tenantId: string,
  adminId: string
) {
  const res = await fetchAdminApi<{ data: { ok: boolean } }>(
    `/admin/tenants/${encodeURIComponent(tenantId)}/admins/${encodeURIComponent(adminId)}`,
    { method: "DELETE" }
  );
  return res.data;
}

export async function fetchAdminTenantUsers(tenantId: string) {
  const res = await fetchAdminApi<{ data: unknown[] }>(
    `/admin/tenants/${encodeURIComponent(tenantId)}/users`
  );
  return Array.isArray(res.data) ? res.data : [];
}

export async function fetchAdminTenantUsage(tenantId: string) {
  const res = await fetchAdminApi<{ data: unknown[] }>(
    `/admin/tenants/${encodeURIComponent(tenantId)}/usage`
  );
  return Array.isArray(res.data) ? res.data : [];
}

export async function fetchAdminTenantEconomics(
  tenantId: string
): Promise<AdminTenantEconomics> {
  const res = await fetchAdminApi<{ data: AdminTenantEconomics }>(
    `/admin/tenants/${encodeURIComponent(tenantId)}/economics`
  );
  return res.data;
}

export type AdminVideoVariant = {
  id: string;
  model_id: string;
  variant_key: string;
  provider: string;
  resolution: string;
  min_duration_seconds: number;
  max_duration_seconds: number;
  supports_text: boolean;
  supports_first_frame: boolean;
  supports_reference_image: boolean;
  supports_audio: boolean;
  sale_unit: "per_second" | "per_request";
  sale_points_per_unit: number;
  enabled: boolean;
  upstream_cost_rmb: number | null;
  max_active_points_per_rmb: number | null;
  floor_revenue_rmb: number | null;
  floor_gross_profit_rmb: number | null;
  floor_gross_margin: number | null;
  target_gross_margin: number;
  min_safe_sale_points: number | null;
  suggested_sale_points: number | null;
  allow_enable: boolean;
  blocks: string[];
};

export type AdminVideoDashboard = {
  route_enabled: boolean;
  upstream_configured: boolean;
  target_gross_margin: number;
  max_active_points_per_rmb: number | null;
  smoke_passed: boolean;
  billing_consistency_clear: boolean;
  summary: {
    success_rate: number | null;
    processing: number;
    manual_review: number;
    failure_reasons: Array<{ code: string; count: number }>;
  };
  models: Array<{ id: string; display_name: string | null; provider: string | null; enabled: boolean; visible: boolean }>;
  variants: AdminVideoVariant[];
  jobs: Array<{ id: string; status: string; model_id: string | null; reserved_points: number; error_code: string | null; created_at: string }>;
};

export async function fetchAdminVideo(): Promise<AdminVideoDashboard> {
  const res = await fetchAdminApi<{ data: AdminVideoDashboard }>("/admin/video");
  return res.data;
}

export async function updateAdminVideoVariant(
  id: string,
  body: { sale_points_per_unit?: number; enabled?: boolean; sale_unit?: "per_second" | "per_request" }
) {
  const res = await fetchAdminApi<{ data: AdminVideoVariant }>(
    `/admin/video/variants/${encodeURIComponent(id)}`,
    { method: "PATCH", json: body, idempotencyKey: crypto.randomUUID() }
  );
  return res.data;
}

export async function resolveAdminVideoJob(id: string, action: "refund" | "settle", resultUrl?: string) {
  const res = await fetchAdminApi<{ data: { id: string; action: string } }>(
    `/admin/video/jobs/${encodeURIComponent(id)}/${action}`,
    { method: "POST", json: resultUrl ? { result_url: resultUrl } : {}, idempotencyKey: crypto.randomUUID() }
  );
  return res.data;
}

export async function createAdminVideoVariant(body: {
  model_id: string;
  resolution: string;
  sale_unit: "per_second" | "per_request";
  sale_points_per_unit: number;
  variant_key?: string;
}) {
  const res = await fetchAdminApi<{ data: AdminVideoVariant }>("/admin/video/variants", {
    method: "POST",
    json: body,
    idempotencyKey: crypto.randomUUID(),
  });
  return res.data;
}
