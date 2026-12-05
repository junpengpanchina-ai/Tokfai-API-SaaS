/**
 * TOK-VIDEO-01A/01B — minimax-h3 video closed-loop unit tests (no real Grsai / no DB).
 *
 *   npx tsx scripts/tok-video-01a-minimax-h3-unit.mts
 *
 * Marker: TOKFAI_TOK_VIDEO_01A_MINIMAX_H3_UNIT_PASS
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PASS = "TOKFAI_TOK_VIDEO_01A_MINIMAX_H3_UNIT_PASS";
const FAIL = "TOKFAI_TOK_VIDEO_01A_MINIMAX_H3_UNIT_FAIL";

function ensureDummyEnv(): void {
  const set = (k: string, v: string) => {
    if (!process.env[k]) process.env[k] = v;
  };
  set("NODE_ENV", "test");
  set("SUPABASE_URL", "https://example.supabase.co");
  set("SUPABASE_JWT_SECRET", "tok-video-01a-jwt-secret-32chars-min!");
  set("TOKEN_PEPPER", "tok-video-01a-token-pepper-32chars-min!");
  set("GRSAI_API_KEY", "tok-video-01a-grsai-key");
  set("STRIPE_WEBHOOK_SECRET", "whsec_tok_video_01a_test");
  set("TOKFAI_REDIS_ENABLED", "false");
  // 01B tests enable the gray switch unless a case explicitly disables it.
  process.env.TOKFAI_VIDEO_MINIMAX_H3_ENABLED = "true";
  // Isolated video upstream env — required before reserve (Codex P2).
  set("VIDEO_GRSAI_API_BASE", "https://video-upstream.test");
  set("VIDEO_GRSAI_API_KEY", "test-video-key");
  // Keep observe window short for timeout-related unit cases unless overridden.
  process.env.VIDEO_TASK_TIMEOUT_MS = String(2 * 60 * 60 * 1000);
}

ensureDummyEnv();

const { ApiError } = await import("../apps/dmit-api/src/errors.ts");
const {
  parseVideoCreateBody,
  computeReservedCredits,
} = await import("../apps/dmit-api/src/videos/validate.ts");
const {
  MINIMAX_H3_CREDITS_PER_SECOND,
  priceCreditsForVideo,
  VIDEO_MODEL_MINIMAX_H3,
} = await import("../apps/dmit-api/src/videos/videoPricing.ts");
const {
  createVideoTask,
  getVideoTaskForUser,
  __videoServiceTestSetDeps,
} = await import("../apps/dmit-api/src/videos/service.ts");
const {
  assertCapabilityAllowed,
  isVideoModel,
  VIDEO_MODEL_NOT_FOR_CHAT_CODE,
  CAPABILITY_POLICY,
} = await import("../apps/dmit-api/src/capabilities/modelCapabilityPolicy.ts");
const { buildApp } = await import("../apps/dmit-api/src/app.ts");
const { createVideoGrsaiAdapter } = await import(
  "../apps/dmit-api/src/videos/videoGrsaiAdapter.ts"
);
const { CATALOG_SEED_ENTRIES, catalogInsertFlags } = await import(
  "../apps/dmit-api/src/catalog/seedModels.ts"
);
const { isMinimaxH3VideoEnabled } = await import(
  "../apps/dmit-api/src/videos/types.ts"
);

let failed = 0;
function pass(label: string) {
  console.log(`PASS  ${label}`);
}
function fail(label: string, detail?: string) {
  failed += 1;
  console.error(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
}
function assert(cond: boolean, label: string, detail?: string) {
  if (cond) pass(label);
  else fail(label, detail);
}

type TaskRow = {
  id: string;
  request_id: string;
  user_id: string;
  api_key_id: string | null;
  tenant_id: string | null;
  provider: string;
  model: string;
  upstream_task_id: string | null;
  status: string;
  prompt: string;
  resolution: string;
  duration: number;
  reserved_credits: number;
  final_credits: number;
  refunded_credits: number;
  billing_status: string;
  result_url: string | null;
  upstream_status: string | null;
  upstream_usage: Record<string, unknown> | null;
  needs_reconcile: boolean;
  reconcile_delta: number | null;
  error_code: string | null;
  error_message: string | null;
  submission_started_at: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

function taskKey(userId: string, requestId: string): string {
  return `${userId}::${requestId}`;
}

function makeMemoryBilling() {
  const tasks = new Map<string, TaskRow>();
  const balances = new Map<string, number>();
  let reserveCalls = 0;
  let settleCalls = 0;
  let releaseCalls = 0;
  let upstreamSubmitCalls = 0;
  let upstreamPollCalls = 0;
  let markProcessingFailTimes = 0;
  let markProcessingFailuresRemaining = 0;

  balances.set("user-a", 100_000);
  balances.set("user-b", 100_000);

  function getTask(userId: string, requestId: string): TaskRow | undefined {
    return tasks.get(taskKey(userId, requestId));
  }

  return {
    tasks,
    balances,
    getTask,
    setMarkProcessingFailures(n: number) {
      markProcessingFailuresRemaining = n;
    },
    stats: () => ({
      reserveCalls,
      settleCalls,
      releaseCalls,
      upstreamSubmitCalls,
      upstreamPollCalls,
      markProcessingFailTimes,
    }),
    setBalance(userId: string, amount: number) {
      balances.set(userId, amount);
    },
    deps: {
      adapter: {
        async submitTextToVideo() {
          upstreamSubmitCalls += 1;
          return {
            upstreamTaskId: `up_${upstreamSubmitCalls}`,
            upstreamStatus: "processing",
            raw: { id: `up_${upstreamSubmitCalls}` },
          };
        },
        async pollResult() {
          upstreamPollCalls += 1;
          return {
            status: "succeeded" as const,
            upstreamStatus: "succeeded",
            resultUrl: "https://cdn.example/video.mp4",
            usage: { duration: 5, resolution: "480p", credits: 6250 },
            errorCode: null,
            errorMessage: null,
            raw: {},
          };
        },
      },
      async reserve(args: {
        requestId: string;
        userId: string;
        apiKeyId: string | null;
        provider: string;
        model: string;
        prompt: string;
        resolution: string;
        duration: number;
        reservedCredits: number;
        tenantId?: string | null;
      }) {
        reserveCalls += 1;
        const key = taskKey(args.userId, args.requestId);
        const existing = tasks.get(key);
        if (existing) {
          return {
            task: existing,
            idempotentReplay: true,
            balanceAfter: balances.get(args.userId) ?? 0,
          };
        }
        const bal = balances.get(args.userId) ?? 0;
        if (bal < args.reservedCredits) {
          throw new ApiError({
            status: 402,
            message: "Insufficient credits.",
            code: "insufficient_credits",
            type: "billing_error",
          });
        }
        balances.set(args.userId, bal - args.reservedCredits);
        const now = new Date().toISOString();
        const task: TaskRow = {
          id: `uuid_${args.userId}_${args.requestId}`,
          request_id: args.requestId,
          user_id: args.userId,
          api_key_id: args.apiKeyId,
          tenant_id: args.tenantId ?? null,
          provider: args.provider,
          model: args.model,
          upstream_task_id: null,
          status: "queued",
          prompt: args.prompt,
          resolution: args.resolution,
          duration: args.duration,
          reserved_credits: args.reservedCredits,
          final_credits: 0,
          refunded_credits: 0,
          billing_status: "reserved",
          result_url: null,
          upstream_status: null,
          upstream_usage: null,
          needs_reconcile: false,
          reconcile_delta: null,
          error_code: null,
          error_message: null,
          submission_started_at: null,
          created_at: now,
          updated_at: now,
          completed_at: null,
        };
        tasks.set(key, task);
        return {
          task,
          idempotentReplay: false,
          balanceAfter: balances.get(args.userId) ?? 0,
        };
      },
      async settle(args: {
        requestId: string;
        userId: string;
        finalCredits: number;
        resultUrl?: string | null;
        upstreamStatus?: string | null;
        upstreamUsage?: Record<string, unknown> | null;
        needsReconcile?: boolean;
        reconcileDelta?: number | null;
      }) {
        settleCalls += 1;
        const task = getTask(args.userId, args.requestId);
        if (!task) {
          throw ApiError.notFound("Video generation not found.", "not_found");
        }
        if (task.user_id !== args.userId) {
          throw ApiError.notFound("Video generation not found.", "not_found");
        }
        if (task.billing_status === "settled") {
          return { task, idempotentReplay: true };
        }
        task.status = "succeeded";
        task.billing_status = "settled";
        task.final_credits = Math.min(args.finalCredits, task.reserved_credits);
        task.result_url = args.resultUrl ?? null;
        task.upstream_status = args.upstreamStatus ?? null;
        task.upstream_usage = args.upstreamUsage ?? null;
        task.needs_reconcile = Boolean(args.needsReconcile);
        task.reconcile_delta = args.reconcileDelta ?? null;
        task.completed_at = new Date().toISOString();
        task.updated_at = task.completed_at;
        return { task, idempotentReplay: false };
      },
      async release(args: {
        requestId: string;
        userId: string;
        status?: "failed" | "timeout";
        errorCode?: string | null;
        errorMessage?: string | null;
        requireUnsubmitted?: boolean;
      }) {
        releaseCalls += 1;
        const task = getTask(args.userId, args.requestId);
        if (!task) {
          throw ApiError.notFound("Video generation not found.", "not_found");
        }
        if (task.user_id !== args.userId) {
          throw ApiError.notFound("Video generation not found.", "not_found");
        }
        if (args.requireUnsubmitted) {
          const stillUnsubmitted =
            task.status === "queued" &&
            !task.submission_started_at &&
            !task.upstream_task_id;
          if (!stillUnsubmitted) {
            return { task, idempotentReplay: true };
          }
        }
        if (task.billing_status === "released") {
          return { task, idempotentReplay: true };
        }
        if (task.billing_status === "reserved") {
          balances.set(
            task.user_id,
            (balances.get(task.user_id) ?? 0) + task.reserved_credits
          );
          task.refunded_credits = task.reserved_credits;
          task.billing_status = "released";
          task.final_credits = 0;
        }
        task.status = args.status ?? "failed";
        task.error_code = args.errorCode ?? null;
        task.error_message = args.errorMessage ?? null;
        task.completed_at = new Date().toISOString();
        task.updated_at = task.completed_at;
        return { task, idempotentReplay: false };
      },
      async loadOwned(args: { requestId: string; userId: string }) {
        const task = getTask(args.userId, args.requestId);
        if (!task || task.user_id !== args.userId) {
          throw ApiError.notFound("Video generation not found.", "not_found");
        }
        return task;
      },
      async markSubmitting(args: {
        taskId: string;
        userId: string;
        requestId: string;
      }) {
        const task = getTask(args.userId, args.requestId);
        if (!task || task.id !== args.taskId || task.user_id !== args.userId) {
          return null;
        }
        if (task.status !== "queued" || task.upstream_task_id) return null;
        const now = new Date().toISOString();
        task.status = "submitting";
        task.submission_started_at = now;
        task.updated_at = now;
        return task;
      },
      async markProcessing(args: {
        taskId: string;
        userId: string;
        requestId: string;
        upstreamTaskId: string;
        upstreamStatus?: string | null;
      }) {
        if (markProcessingFailuresRemaining > 0) {
          markProcessingFailuresRemaining -= 1;
          markProcessingFailTimes += 1;
          throw new ApiError({
            status: 500,
            message: "simulated persist failure",
            code: "video_task_update_failed",
            type: "server_error",
          });
        }
        const task = getTask(args.userId, args.requestId);
        if (!task || task.id !== args.taskId || task.user_id !== args.userId) {
          throw new Error("missing");
        }
        task.status = "processing";
        task.upstream_task_id = args.upstreamTaskId;
        task.upstream_status = args.upstreamStatus ?? "processing";
        task.updated_at = new Date().toISOString();
        return task;
      },
      async markNeedsReconcile(args: {
        taskId: string;
        userId: string;
        requestId: string;
        errorCode?: string | null;
        errorMessage?: string | null;
      }) {
        const task = getTask(args.userId, args.requestId);
        if (!task || task.id !== args.taskId || task.user_id !== args.userId) {
          throw new Error("missing");
        }
        task.needs_reconcile = true;
        task.error_code = args.errorCode ?? "video_needs_reconcile";
        task.error_message =
          args.errorMessage ?? "Video task requires reconciliation.";
        task.updated_at = new Date().toISOString();
        return task;
      },
    },
  };
}

const baseInput = {
  model: "minimax-h3" as const,
  prompt: "ocean",
  resolution: "480p" as const,
  duration: 5,
};

// --- Pure pricing / validation (01A regression) -------------------------------

assert(
  MINIMAX_H3_CREDITS_PER_SECOND["480p"] === 1250 &&
    MINIMAX_H3_CREDITS_PER_SECOND["768p"] === 1750 &&
    MINIMAX_H3_CREDITS_PER_SECOND["1080p"] === 3750,
  "configurable per-second rates (480/768/1080)"
);

assert(
  priceCreditsForVideo({
    model: VIDEO_MODEL_MINIMAX_H3,
    resolution: "480p",
    durationSeconds: 5,
  }) === 6250,
  "480p 5s = 6250 credits"
);

{
  let rejected = false;
  try {
    parseVideoCreateBody({
      model: "minimax-h3",
      prompt: "x",
      resolution: "1080p",
      duration: 11,
    });
  } catch (e) {
    rejected = e instanceof ApiError && e.code === "invalid_duration";
  }
  assert(rejected, "12. 1080p >10s rejected");
}

{
  let rejected = false;
  try {
    parseVideoCreateBody({
      model: "minimax-h3",
      prompt: "x",
      resolution: "480p",
      duration: 16,
    });
  } catch (e) {
    rejected = e instanceof ApiError && e.code === "invalid_duration";
  }
  assert(rejected, "12b. 480p >15s rejected");
}

{
  let rejected = false;
  try {
    parseVideoCreateBody({
      model: "minimax-h3",
      prompt: "x",
      resolution: "768p",
      duration: 16,
    });
  } catch (e) {
    rejected = e instanceof ApiError && e.code === "invalid_duration";
  }
  assert(rejected, "12c. 768p >15s rejected");
}

{
  let rejected = false;
  try {
    parseVideoCreateBody({
      model: "wan-3.0",
      prompt: "x",
      resolution: "480p",
      duration: 5,
    });
  } catch (e) {
    rejected =
      e instanceof ApiError && e.code === "video_model_not_available";
  }
  assert(rejected, "10. non-minimax-h3 model rejected");
}

assert(isVideoModel("minimax-h3") === true, "minimax-h3 is video model");

{
  let ok = false;
  try {
    assertCapabilityAllowed("minimax-h3", "video_generation");
    ok = true;
  } catch {
    ok = false;
  }
  assert(ok, "minimax-h3 allowed for video_generation");
}

assert(
  CAPABILITY_POLICY.video_generation.status === "reserved",
  "global video_generation status remains reserved (p948 compat)"
);

assert(
  VIDEO_MODEL_NOT_FOR_CHAT_CODE === "video_model_not_for_chat",
  "video_model_not_for_chat code exported"
);

{
  const seed = CATALOG_SEED_ENTRIES.find((e) => e.id === "minimax-h3");
  const flags = seed ? catalogInsertFlags(seed) : null;
  assert(
    seed?.billing_type === "video" &&
      flags?.enabled === false &&
      flags?.visible === false &&
      flags?.pricing_enabled === false &&
      flags?.pricing_visible === false,
    "seedModels minimax-h3 billing_type is video and catalog insert stays unpublished"
  );
}

// --- 01A closed-loop regressions ---------------------------------------------

{
  const mem = makeMemoryBilling();
  mem.setBalance("user-a", 100);
  __videoServiceTestSetDeps(mem.deps);

  let rejected = false;
  try {
    await createVideoTask({
      input: { ...baseInput, prompt: "cat" },
      requestId: "req_insufficient",
      userId: "user-a",
      apiKeyId: "key-a",
    });
  } catch (e) {
    rejected = e instanceof ApiError && e.code === "insufficient_credits";
  }
  assert(
    rejected && mem.stats().upstreamSubmitCalls === 0,
    "1. insufficient credits rejects; no upstream"
  );
  __videoServiceTestSetDeps(null);
}

{
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps(mem.deps);
  const first = await createVideoTask({
    input: baseInput,
    requestId: "req_once",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  assert(
    !first.idempotentReplay &&
      first.upstreamCalled &&
      mem.stats().reserveCalls === 1 &&
      mem.balances.get("user-a") === 100_000 - 6250,
    "2. legal task reserves once"
  );

  const second = await createVideoTask({
    input: baseInput,
    requestId: "req_once",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  assert(
    second.idempotentReplay &&
      !second.upstreamCalled &&
      mem.stats().reserveCalls === 2 &&
      mem.stats().upstreamSubmitCalls === 1 &&
      mem.balances.get("user-a") === 100_000 - 6250,
    "3. same request_id returns original; no double charge / no re-submit"
  );
  __videoServiceTestSetDeps(null);
}

{
  // 01B: submit failure after entering submitting → no refund, needs_reconcile.
  const mem = makeMemoryBilling();
  let submitAttempts = 0;
  mem.deps.adapter = {
    async submitTextToVideo() {
      submitAttempts += 1;
      throw new ApiError({
        status: 502,
        message: "upstream down",
        code: "video_upstream_error",
        type: "upstream_error",
      });
    },
    async pollResult() {
      throw new Error("should not poll");
    },
  };
  __videoServiceTestSetDeps(mem.deps);

  const before = mem.balances.get("user-a")!;
  let failedSubmit = false;
  try {
    await createVideoTask({
      input: { ...baseInput, prompt: "fail", duration: 2 },
      requestId: "req_up_fail",
      userId: "user-a",
      apiKeyId: "key-a",
    });
  } catch (e) {
    failedSubmit = e instanceof ApiError && e.code === "video_upstream_error";
  }
  const task = mem.getTask("user-a", "req_up_fail")!;
  assert(
    failedSubmit &&
      mem.balances.get("user-a") === before - 1250 * 2 &&
      mem.stats().releaseCalls === 0 &&
      task.billing_status === "reserved" &&
      task.needs_reconcile === true &&
      task.status === "submitting",
    "4. upstream submit failure keeps reserved + needs_reconcile (no refund)"
  );

  const replay = await createVideoTask({
    input: { ...baseInput, prompt: "fail", duration: 2 },
    requestId: "req_up_fail",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  assert(
    replay.idempotentReplay &&
      !replay.upstreamCalled &&
      replay.response.status === "pending_reconciliation" &&
      submitAttempts === 1 &&
      mem.stats().releaseCalls === 0 &&
      mem.balances.get("user-a") === before - 1250 * 2,
    "4b. submit-failure retry returns pending_reconciliation and does not resubmit"
  );
  __videoServiceTestSetDeps(null);
}

{
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps(mem.deps);
  await createVideoTask({
    input: baseInput,
    requestId: "req_success",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  const balAfterReserve = mem.balances.get("user-a");
  const got = await getVideoTaskForUser({
    requestId: "req_success",
    userId: "user-a",
  });
  assert(
    got.status === "succeeded" &&
      got.final_credits === 6250 &&
      mem.stats().settleCalls === 1 &&
      mem.balances.get("user-a") === balAfterReserve,
    "5. final success settles without second debit"
  );

  const again = await getVideoTaskForUser({
    requestId: "req_success",
    userId: "user-a",
  });
  assert(
    again.status === "succeeded" && mem.stats().settleCalls === 1,
    "7a. repeat poll does not re-settle"
  );
  __videoServiceTestSetDeps(null);
}

{
  const mem = makeMemoryBilling();
  mem.deps.adapter = {
    async submitTextToVideo() {
      return {
        upstreamTaskId: "up_fail_final",
        upstreamStatus: "processing",
        raw: {},
      };
    },
    async pollResult() {
      return {
        status: "failed" as const,
        upstreamStatus: "failed",
        resultUrl: null,
        usage: null,
        errorCode: "video_upstream_failed",
        errorMessage: "failed",
        raw: {},
      };
    },
  };
  __videoServiceTestSetDeps(mem.deps);
  const before = mem.balances.get("user-a")!;
  await createVideoTask({
    input: { ...baseInput, prompt: "boom", duration: 3 },
    requestId: "req_final_fail",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  const got = await getVideoTaskForUser({
    requestId: "req_final_fail",
    userId: "user-a",
  });
  assert(
    got.status === "failed" &&
      got.billing_status === "released" &&
      mem.stats().releaseCalls === 1 &&
      mem.balances.get("user-a") === before,
    "6. final failure releases once"
  );

  await getVideoTaskForUser({ requestId: "req_final_fail", userId: "user-a" });
  assert(mem.stats().releaseCalls === 1, "7b. repeat poll does not re-release");
  __videoServiceTestSetDeps(null);
}

{
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps(mem.deps);
  await createVideoTask({
    input: { ...baseInput, prompt: "private", duration: 1 },
    requestId: "req_owner",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  let denied = false;
  try {
    await getVideoTaskForUser({ requestId: "req_owner", userId: "user-b" });
  } catch (e) {
    denied = e instanceof ApiError && (e.code === "not_found" || e.status === 404);
  }
  assert(denied, "8. different user cannot read task");
  __videoServiceTestSetDeps(null);
}

// --- TOK-VIDEO-01B new cases -------------------------------------------------

{
  // 1. Two users same request_id — isolated.
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps(mem.deps);
  const a = await createVideoTask({
    input: { ...baseInput, prompt: "user-a-video" },
    requestId: "shared_req",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  const b = await createVideoTask({
    input: { ...baseInput, prompt: "user-b-video" },
    requestId: "shared_req",
    userId: "user-b",
    apiKeyId: "key-b",
  });
  assert(
    !a.idempotentReplay &&
      !b.idempotentReplay &&
      mem.stats().upstreamSubmitCalls === 2 &&
      mem.getTask("user-a", "shared_req")?.prompt === "user-a-video" &&
      mem.getTask("user-b", "shared_req")?.prompt === "user-b-video" &&
      mem.balances.get("user-a") === 100_000 - 6250 &&
      mem.balances.get("user-b") === 100_000 - 6250,
    "01B-1. two users same request_id do not collide"
  );

  let crossRead = false;
  try {
    await getVideoTaskForUser({ requestId: "shared_req", userId: "user-b" });
    const resp = await getVideoTaskForUser({
      requestId: "shared_req",
      userId: "user-a",
    });
    crossRead = resp.prompt === "user-a-video";
  } catch {
    crossRead = false;
  }
  assert(crossRead, "01B-1b. each user only reads own task for shared request_id");
  __videoServiceTestSetDeps(null);
}

{
  // 2. Same user repeat request_id — no double reserve / submit (covered above as #3).
  assert(true, "01B-2. same-user idempotent request_id (see test 3)");
}

{
  // 3. settle/release cannot operate other user's task.
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps(mem.deps);
  await createVideoTask({
    input: { ...baseInput, duration: 1 },
    requestId: "req_settle_iso",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  let settleDenied = false;
  try {
    await mem.deps.settle({
      requestId: "req_settle_iso",
      userId: "user-b",
      finalCredits: 100,
    });
  } catch (e) {
    settleDenied =
      e instanceof ApiError && (e.code === "not_found" || e.status === 404);
  }
  let releaseDenied = false;
  try {
    await mem.deps.release({
      requestId: "req_settle_iso",
      userId: "user-b",
      status: "failed",
    });
  } catch (e) {
    releaseDenied =
      e instanceof ApiError && (e.code === "not_found" || e.status === 404);
  }
  const ownerTask = mem.getTask("user-a", "req_settle_iso")!;
  assert(
    settleDenied &&
      releaseDenied &&
      ownerTask.billing_status === "reserved" &&
      ownerTask.user_id === "user-a",
    "01B-3. settle/release cannot touch other user's task"
  );
  __videoServiceTestSetDeps(null);
}

{
  // 4. Past local timeout but upstream succeeded → settle, no refund.
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps(mem.deps);
  await createVideoTask({
    input: baseInput,
    requestId: "req_late_poll",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  const task = mem.getTask("user-a", "req_late_poll")!;
  task.created_at = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const balBefore = mem.balances.get("user-a");
  const got = await getVideoTaskForUser({
    requestId: "req_late_poll",
    userId: "user-a",
  });
  assert(
    got.status === "succeeded" &&
      got.billing_status === "settled" &&
      mem.balances.get("user-a") === balBefore &&
      mem.stats().releaseCalls === 0,
    "01B-4. past observe timeout + upstream succeeded → settle, no refund"
  );
  __videoServiceTestSetDeps(null);
}

{
  // 5. Timeout + upstream still processing → no refund, needs_reconcile.
  const mem = makeMemoryBilling();
  mem.deps.adapter = {
    async submitTextToVideo() {
      return {
        upstreamTaskId: "up_still",
        upstreamStatus: "processing",
        raw: {},
      };
    },
    async pollResult() {
      return {
        status: "processing" as const,
        upstreamStatus: "processing",
        resultUrl: null,
        usage: null,
        errorCode: null,
        errorMessage: null,
        raw: {},
      };
    },
  };
  __videoServiceTestSetDeps(mem.deps);
  await createVideoTask({
    input: { ...baseInput, duration: 1 },
    requestId: "req_still_proc",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  const task = mem.getTask("user-a", "req_still_proc")!;
  task.created_at = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const bal = mem.balances.get("user-a");
  const got = await getVideoTaskForUser({
    requestId: "req_still_proc",
    userId: "user-a",
  });
  assert(
    got.billing_status === "reserved" &&
      got.needs_reconcile === true &&
      mem.stats().releaseCalls === 0 &&
      mem.balances.get("user-a") === bal,
    "01B-5. observe timeout + still processing → no refund, needs_reconcile"
  );
  __videoServiceTestSetDeps(null);
}

{
  // 6. Poll network failure → no refund, needs_reconcile.
  const mem = makeMemoryBilling();
  mem.deps.adapter = {
    async submitTextToVideo() {
      return {
        upstreamTaskId: "up_net",
        upstreamStatus: "processing",
        raw: {},
      };
    },
    async pollResult() {
      throw new ApiError({
        status: 502,
        message: "transport",
        code: "video_upstream_transport_error",
        type: "upstream_error",
      });
    },
  };
  __videoServiceTestSetDeps(mem.deps);
  await createVideoTask({
    input: { ...baseInput, duration: 1 },
    requestId: "req_poll_net",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  const bal = mem.balances.get("user-a");
  const got = await getVideoTaskForUser({
    requestId: "req_poll_net",
    userId: "user-a",
  });
  assert(
    got.billing_status === "reserved" &&
      got.needs_reconcile === true &&
      mem.stats().releaseCalls === 0 &&
      mem.balances.get("user-a") === bal,
    "01B-6. poll network failure → no refund, needs_reconcile"
  );
  __videoServiceTestSetDeps(null);
}

{
  // 7. Stale queued never submitted → can release.
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps({
    ...mem.deps,
    adapter: {
      async submitTextToVideo() {
        throw new Error("should not submit on stale GET");
      },
      async pollResult() {
        throw new Error("should not poll");
      },
    },
  });
  const now = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  mem.balances.set("user-a", 100_000 - 1250);
  mem.tasks.set(taskKey("user-a", "req_abandoned"), {
    id: "uuid_abandoned",
    request_id: "req_abandoned",
    user_id: "user-a",
    api_key_id: "key-a",
    tenant_id: null,
    provider: "video_grsai",
    model: "minimax-h3",
    upstream_task_id: null,
    status: "queued",
    prompt: "stuck",
    resolution: "480p",
    duration: 1,
    reserved_credits: 1250,
    final_credits: 0,
    refunded_credits: 0,
    billing_status: "reserved",
    result_url: null,
    upstream_status: null,
    upstream_usage: null,
    needs_reconcile: false,
    reconcile_delta: null,
    error_code: null,
    error_message: null,
    submission_started_at: null,
    created_at: now,
    updated_at: now,
    completed_at: null,
  });
  const got = await getVideoTaskForUser({
    requestId: "req_abandoned",
    userId: "user-a",
  });
  assert(
    got.status === "timeout" &&
      got.billing_status === "released" &&
      mem.balances.get("user-a") === 100_000 &&
      mem.stats().releaseCalls === 1,
    "01B-7. stale queued never-submitted can release"
  );
  __videoServiceTestSetDeps(null);
}

{
  // 8. submitting without upstream_task_id → no refund, no resubmit.
  const mem = makeMemoryBilling();
  let submits = 0;
  __videoServiceTestSetDeps({
    ...mem.deps,
    adapter: {
      async submitTextToVideo() {
        submits += 1;
        throw new Error("must not resubmit");
      },
      async pollResult() {
        throw new Error("should not poll");
      },
    },
  });
  const now = new Date().toISOString();
  mem.balances.set("user-a", 100_000 - 1250);
  mem.tasks.set(taskKey("user-a", "req_submitting"), {
    id: "uuid_submitting",
    request_id: "req_submitting",
    user_id: "user-a",
    api_key_id: "key-a",
    tenant_id: null,
    provider: "video_grsai",
    model: "minimax-h3",
    upstream_task_id: null,
    status: "submitting",
    prompt: "ambiguous",
    resolution: "480p",
    duration: 1,
    reserved_credits: 1250,
    final_credits: 0,
    refunded_credits: 0,
    billing_status: "reserved",
    result_url: null,
    upstream_status: null,
    upstream_usage: null,
    needs_reconcile: false,
    reconcile_delta: null,
    error_code: null,
    error_message: null,
    submission_started_at: now,
    created_at: now,
    updated_at: now,
    completed_at: null,
  });

  const replay = await createVideoTask({
    input: { ...baseInput, duration: 1 },
    requestId: "req_submitting",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  assert(
    replay.idempotentReplay &&
      !replay.upstreamCalled &&
      replay.response.status === "pending_reconciliation" &&
      replay.response.needs_reconcile === true &&
      replay.response.billing_status === "reserved" &&
      submits === 0 &&
      mem.stats().releaseCalls === 0,
    "01B-8b. submitting w/o upstream → pending_reconciliation, no resubmit, no refund"
  );

  const got = await getVideoTaskForUser({
    requestId: "req_submitting",
    userId: "user-a",
  });
  assert(
    got.status === "pending_reconciliation" &&
      got.needs_reconcile === true &&
      got.billing_status === "reserved" &&
      mem.stats().releaseCalls === 0 &&
      submits === 0,
    "01B-8a. submitting w/o upstream GET stays pending_reconciliation"
  );
  __videoServiceTestSetDeps(null);
}

{
  // 9. Upstream success but saving upstream_task_id fails → no refund, no second submit.
  const mem = makeMemoryBilling();
  mem.setMarkProcessingFailures(10); // exceed retry budget
  __videoServiceTestSetDeps(mem.deps);
  const before = mem.balances.get("user-a")!;
  let failedPersist = false;
  try {
    await createVideoTask({
      input: { ...baseInput, duration: 1 },
      requestId: "req_persist_fail",
      userId: "user-a",
      apiKeyId: "key-a",
    });
  } catch (e) {
    failedPersist =
      e instanceof ApiError && e.code === "video_upstream_id_persist_failed";
  }
  const task = mem.getTask("user-a", "req_persist_fail")!;
  assert(
    failedPersist &&
      mem.stats().upstreamSubmitCalls === 1 &&
      mem.stats().releaseCalls === 0 &&
      task.upstream_task_id === null &&
      task.needs_reconcile === true &&
      String(task.error_message ?? "").includes("up_1") &&
      mem.balances.get("user-a") === before - 1250,
    "01B-9a. persist upstream id failure → no refund, id kept for reconcile"
  );

  const replay = await createVideoTask({
    input: { ...baseInput, duration: 1 },
    requestId: "req_persist_fail",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  assert(
    replay.idempotentReplay &&
      !replay.upstreamCalled &&
      replay.response.status === "pending_reconciliation" &&
      mem.stats().upstreamSubmitCalls === 1 &&
      mem.stats().releaseCalls === 0,
    "01B-9b. persist failure → no second upstream submit"
  );
  __videoServiceTestSetDeps(null);
}

{
  // 10. Feature flag off → no reserve, no upstream.
  process.env.TOKFAI_VIDEO_MINIMAX_H3_ENABLED = "false";
  assert(isMinimaxH3VideoEnabled() === false, "01B-10a. flag default/off reads false");
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps(mem.deps);
  let blocked = false;
  try {
    await createVideoTask({
      input: baseInput,
      requestId: "req_flag_off",
      userId: "user-a",
      apiKeyId: "key-a",
    });
  } catch (e) {
    blocked =
      e instanceof ApiError && e.code === "capability_not_available";
  }
  assert(
    blocked &&
      mem.stats().reserveCalls === 0 &&
      mem.stats().upstreamSubmitCalls === 0 &&
      mem.balances.get("user-a") === 100_000,
    "01B-10. feature flag off → no reserve, no upstream"
  );
  process.env.TOKFAI_VIDEO_MINIMAX_H3_ENABLED = "true";
  __videoServiceTestSetDeps(null);
}

{
  // 11. Feature flag on → minimal closed loop still works.
  process.env.TOKFAI_VIDEO_MINIMAX_H3_ENABLED = "true";
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps(mem.deps);
  const created = await createVideoTask({
    input: { ...baseInput, duration: 1 },
    requestId: "req_flag_on",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  const got = await getVideoTaskForUser({
    requestId: "req_flag_on",
    userId: "user-a",
  });
  assert(
    created.upstreamCalled &&
      got.status === "succeeded" &&
      got.billing_status === "settled",
    "01B-11. feature flag on → minimal closed loop passes"
  );
  __videoServiceTestSetDeps(null);
}

{
  // 12. Upstream submit body includes replyType=json.
  const prevBase = process.env.VIDEO_GRSAI_API_BASE;
  const prevKey = process.env.VIDEO_GRSAI_API_KEY;
  process.env.VIDEO_GRSAI_API_BASE = "https://video-upstream.test";
  process.env.VIDEO_GRSAI_API_KEY = "test-video-key";

  let capturedBody: Record<string, unknown> | null = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body ?? "{}"));
    return new Response(JSON.stringify({ id: "up_reply_type", status: "processing" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const adapter = createVideoGrsaiAdapter();
    await adapter.submitTextToVideo({
      model: "minimax-h3",
      prompt: "hi",
      resolution: "480p",
      duration: 1,
      requestId: "req_reply_type",
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (prevBase === undefined) delete process.env.VIDEO_GRSAI_API_BASE;
    else process.env.VIDEO_GRSAI_API_BASE = prevBase;
    if (prevKey === undefined) delete process.env.VIDEO_GRSAI_API_KEY;
    else process.env.VIDEO_GRSAI_API_KEY = prevKey;
  }

  assert(
    capturedBody?.replyType === "json",
    "01B-12. upstream submit body includes replyType=json"
  );
}

{
  // Field anomaly: upstream says succeeded but omits the result URL.
  // Must not be classified as a terminal failure (that would refund).
  const prevBase = process.env.VIDEO_GRSAI_API_BASE;
  const prevKey = process.env.VIDEO_GRSAI_API_KEY;
  process.env.VIDEO_GRSAI_API_BASE = "https://video-upstream.test";
  process.env.VIDEO_GRSAI_API_KEY = "test-video-key";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => {
    const href = String(url);
    if (href.includes("/result")) {
      return new Response(JSON.stringify({ status: "succeeded", id: "up_bad" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: "unexpected" }), { status: 500 });
  }) as typeof fetch;

  let invalid = false;
  try {
    const adapter = createVideoGrsaiAdapter();
    await adapter.pollResult({
      upstreamTaskId: "up_bad",
      requestId: "req_bad_payload",
    });
  } catch (e) {
    invalid =
      e instanceof ApiError && e.code === "video_upstream_invalid_response";
  } finally {
    globalThis.fetch = originalFetch;
    if (prevBase === undefined) delete process.env.VIDEO_GRSAI_API_BASE;
    else process.env.VIDEO_GRSAI_API_BASE = prevBase;
    if (prevKey === undefined) delete process.env.VIDEO_GRSAI_API_KEY;
    else process.env.VIDEO_GRSAI_API_KEY = prevKey;
  }
  assert(
    invalid,
    "01B-6b. succeeded without result URL is a field anomaly, not terminal failure"
  );
}

{
  // Service: field anomaly during poll does not refund.
  const mem = makeMemoryBilling();
  mem.deps.adapter = {
    async submitTextToVideo() {
      return {
        upstreamTaskId: "up_anomaly",
        upstreamStatus: "processing",
        raw: {},
      };
    },
    async pollResult() {
      throw new ApiError({
        status: 502,
        message: "Video upstream succeeded without a result URL.",
        code: "video_upstream_invalid_response",
        type: "upstream_error",
      });
    },
  };
  __videoServiceTestSetDeps(mem.deps);
  await createVideoTask({
    input: { ...baseInput, duration: 1 },
    requestId: "req_field_anomaly",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  const bal = mem.balances.get("user-a");
  const got = await getVideoTaskForUser({
    requestId: "req_field_anomaly",
    userId: "user-a",
  });
  assert(
    got.billing_status === "reserved" &&
      got.needs_reconcile === true &&
      mem.stats().releaseCalls === 0 &&
      mem.balances.get("user-a") === bal,
    "01B-6c. poll field anomaly → no refund, needs_reconcile"
  );
  __videoServiceTestSetDeps(null);
}

{
  // Stale queued release loses the race to a concurrent submit.
  const mem = makeMemoryBilling();
  const now = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  mem.balances.set("user-a", 100_000 - 1250);
  mem.tasks.set(taskKey("user-a", "req_race_submit"), {
    id: "uuid_race",
    request_id: "req_race_submit",
    user_id: "user-a",
    api_key_id: "key-a",
    tenant_id: null,
    provider: "video_grsai",
    model: "minimax-h3",
    upstream_task_id: null,
    status: "queued",
    prompt: "race",
    resolution: "480p",
    duration: 1,
    reserved_credits: 1250,
    final_credits: 0,
    refunded_credits: 0,
    billing_status: "reserved",
    result_url: null,
    upstream_status: null,
    upstream_usage: null,
    needs_reconcile: false,
    reconcile_delta: null,
    error_code: null,
    error_message: null,
    submission_started_at: null,
    created_at: now,
    updated_at: now,
    completed_at: null,
  });
  const originalRelease = mem.deps.release;
  mem.deps.release = async (args) => {
    const task = mem.getTask(args.userId, args.requestId);
    if (task && args.requireUnsubmitted) {
      task.status = "submitting";
      task.submission_started_at = new Date().toISOString();
    }
    return originalRelease(args);
  };
  __videoServiceTestSetDeps({
    ...mem.deps,
    adapter: {
      async submitTextToVideo() {
        throw new Error("must not submit while releasing a raced task");
      },
      async pollResult() {
        throw new Error("must not poll");
      },
    },
  });
  const got = await getVideoTaskForUser({
    requestId: "req_race_submit",
    userId: "user-a",
  });
  assert(
    got.billing_status === "reserved" &&
      got.status === "pending_reconciliation" &&
      mem.balances.get("user-a") === 100_000 - 1250,
    "01B-7b. stale release does not refund once submit has started"
  );
  __videoServiceTestSetDeps(null);
}

{
  // Replay of a queued reservation must submit the persisted parameters,
  // not a later body that would cost more than the reserve.
  const mem = makeMemoryBilling();
  const now = new Date().toISOString();
  mem.balances.set("user-a", 100_000 - 1250);
  mem.tasks.set(taskKey("user-a", "req_param_lock"), {
    id: "uuid_param_lock",
    request_id: "req_param_lock",
    user_id: "user-a",
    api_key_id: "key-a",
    tenant_id: null,
    provider: "video_grsai",
    model: "minimax-h3",
    upstream_task_id: null,
    status: "queued",
    prompt: "original ocean",
    resolution: "480p",
    duration: 1,
    reserved_credits: 1250,
    final_credits: 0,
    refunded_credits: 0,
    billing_status: "reserved",
    result_url: null,
    upstream_status: null,
    upstream_usage: null,
    needs_reconcile: false,
    reconcile_delta: null,
    error_code: null,
    error_message: null,
    submission_started_at: null,
    created_at: now,
    updated_at: now,
    completed_at: null,
  });
  let submitted = false;
  __videoServiceTestSetDeps({
    ...mem.deps,
    adapter: {
      async submitTextToVideo() {
        submitted = true;
        throw new Error("must not submit a mismatched replay");
      },
      async pollResult() {
        throw new Error("must not poll");
      },
    },
  });
  let mismatch = false;
  try {
    await createVideoTask({
      input: {
        model: "minimax-h3",
        prompt: "different expensive prompt",
        resolution: "1080p",
        duration: 10,
      },
      requestId: "req_param_lock",
      userId: "user-a",
      apiKeyId: "key-a",
    });
  } catch (e) {
    mismatch =
      e instanceof ApiError && e.code === "video_request_id_params_mismatch";
  }
  const locked = mem.getTask("user-a", "req_param_lock");
  assert(
    mismatch &&
      !submitted &&
      locked?.upstream_task_id == null &&
      locked?.billing_status === "reserved" &&
      locked?.prompt === "original ocean" &&
      mem.balances.get("user-a") === 100_000 - 1250,
    "01B-14. queued retry with different params is rejected and not submitted"
  );
  __videoServiceTestSetDeps(null);
}

{
  // Missing upstream env must fail before reserve.
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps({
    ...mem.deps,
    adapter: {
      assertConfigured() {
        throw new ApiError({
          status: 503,
          message: "Video upstream is not configured.",
          code: "video_upstream_not_configured",
          type: "server_error",
        });
      },
      async submitTextToVideo() {
        throw new Error("must not submit");
      },
      async pollResult() {
        throw new Error("must not poll");
      },
    },
  });
  let blocked = false;
  try {
    await createVideoTask({
      input: baseInput,
      requestId: "req_no_env",
      userId: "user-a",
      apiKeyId: "key-a",
    });
  } catch (e) {
    blocked =
      e instanceof ApiError && e.code === "video_upstream_not_configured";
  }
  assert(
    blocked &&
      mem.stats().reserveCalls === 0 &&
      mem.balances.get("user-a") === 100_000,
    "01B-15. missing upstream config does not reserve credits"
  );
  __videoServiceTestSetDeps(null);
}

{
  // If config is rejected only after submitting was claimed, release.
  // Do not leave the task in pending_reconciliation.
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps({
    ...mem.deps,
    adapter: {
      async submitTextToVideo() {
        throw new ApiError({
          status: 503,
          message: "Video upstream is not configured.",
          code: "video_upstream_not_configured",
          type: "server_error",
        });
      },
      async pollResult() {
        throw new Error("must not poll");
      },
    },
  });
  let blocked = false;
  try {
    await createVideoTask({
      input: { ...baseInput, duration: 1 },
      requestId: "req_config_after_claim",
      userId: "user-a",
      apiKeyId: "key-a",
    });
  } catch (e) {
    blocked =
      e instanceof ApiError && e.code === "video_upstream_not_configured";
  }
  const task = mem.getTask("user-a", "req_config_after_claim");
  assert(
    blocked &&
      task?.billing_status === "released" &&
      task?.needs_reconcile === false &&
      mem.stats().releaseCalls === 1 &&
      mem.balances.get("user-a") === 100_000,
    "01B-15b. pre-submit config error releases the reservation"
  );

  const replay = await createVideoTask({
    input: { ...baseInput, duration: 1 },
    requestId: "req_config_after_claim",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  assert(
    replay.idempotentReplay &&
      !replay.upstreamCalled &&
      replay.response.status === "failed" &&
      replay.response.billing_status === "released" &&
      mem.stats().releaseCalls === 1,
    "01B-15c. config failure retry is not stuck in pending_reconciliation"
  );
  __videoServiceTestSetDeps(null);
}

// --- Route mount + chat isolation static checks -------------------------------

{
  const app = buildApp();
  assert(typeof app.fetch === "function", "app builds with video routes mounted");
}

{
  const { readFileSync } = await import("node:fs");
  const execSrc = readFileSync(
    join(ROOT, "apps/dmit-api/src/lib/executeChatCompletion.ts"),
    "utf8"
  );
  assert(
    execSrc.includes("VIDEO_MODEL_NOT_FOR_CHAT_CODE") &&
      execSrc.includes("isVideoModel") &&
      execSrc.includes('billing_status: "not_billable"'),
    "9. chat/responses reject video models as not_billable (source)"
  );

  const migration = readFileSync(
    join(ROOT, "supabase/migrations/0042_video_generation_tasks.sql"),
    "utf8"
  );
  assert(
    migration.includes("unique (user_id, request_id)") &&
      migration.includes("video_reserve:' || p_user_id") &&
      migration.includes("video_release:' || p_user_id") &&
      migration.includes("p_require_unsubmitted") &&
      migration.includes("submission_started_at is not null") &&
      migration.includes("type = 'refund' and reference_id = v_reference_id") &&
      migration.includes("p_user_id") &&
      migration.includes("'submitting'") &&
      /enabled\s*=\s*false/.test(migration) &&
      /visible\s*=\s*false/.test(migration) &&
      !migration.includes("unique (request_id)"),
    "01B migration: tenant unique, ledger refs, submitting, model gated off"
  );
}

{
  const input = parseVideoCreateBody({
    model: "minimax-h3",
    prompt: "hello",
    resolution: "1080p",
    duration: 10,
  });
  assert(
    computeReservedCredits(input) === 3750 * 10,
    "1080p 10s pricing"
  );
}

{
  // Codex P2: missing VIDEO_GRSAI_* must reject before reserve.
  const prevBase = process.env.VIDEO_GRSAI_API_BASE;
  const prevKey = process.env.VIDEO_GRSAI_API_KEY;
  delete process.env.VIDEO_GRSAI_API_BASE;
  delete process.env.VIDEO_GRSAI_API_KEY;
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps(mem.deps);
  let blocked = false;
  try {
    await createVideoTask({
      input: {
        model: "minimax-h3",
        prompt: "no-env",
        resolution: "480p",
        duration: 1,
      },
      requestId: "req_no_env",
      userId: "user-a",
      apiKeyId: "key-a",
    });
  } catch (e) {
    blocked =
      e instanceof ApiError && e.code === "video_upstream_not_configured";
  }
  assert(
    blocked &&
      mem.stats().reserveCalls === 0 &&
      mem.stats().upstreamSubmitCalls === 0 &&
      mem.balances.get("user-a") === 100_000,
    "Codex P2: missing VIDEO_GRSAI_* rejects before reserve"
  );
  if (prevBase === undefined) delete process.env.VIDEO_GRSAI_API_BASE;
  else process.env.VIDEO_GRSAI_API_BASE = prevBase;
  if (prevKey === undefined) delete process.env.VIDEO_GRSAI_API_KEY;
  else process.env.VIDEO_GRSAI_API_KEY = prevKey;
  __videoServiceTestSetDeps(null);
}

{
  // Codex P1: queued recovery must submit persisted params, not retry body.
  const mem = makeMemoryBilling();
  let submittedDuration: number | null = null;
  let submittedResolution: string | null = null;
  __videoServiceTestSetDeps({
    ...mem.deps,
    adapter: {
      async submitTextToVideo(args) {
        submittedDuration = args.duration;
        submittedResolution = args.resolution;
        return {
          upstreamTaskId: "up_persisted_params",
          upstreamStatus: "processing",
          raw: {},
        };
      },
      async pollResult() {
        return {
          status: "processing" as const,
          upstreamStatus: "processing",
          resultUrl: null,
          usage: null,
          errorCode: null,
          errorMessage: null,
          raw: {},
        };
      },
    },
  });

  const now = new Date().toISOString();
  mem.balances.set("user-a", 100_000 - 1250);
  mem.tasks.set(taskKey("user-a", "req_param_recover"), {
    id: "uuid_param_recover",
    request_id: "req_param_recover",
    user_id: "user-a",
    api_key_id: "key-a",
    tenant_id: null,
    provider: "video_grsai",
    model: "minimax-h3",
    upstream_task_id: null,
    status: "queued",
    prompt: "cheap-clip",
    resolution: "480p",
    duration: 1,
    reserved_credits: 1250,
    final_credits: 0,
    refunded_credits: 0,
    billing_status: "reserved",
    result_url: null,
    upstream_status: null,
    upstream_usage: null,
    needs_reconcile: false,
    reconcile_delta: null,
    error_code: null,
    error_message: null,
    submission_started_at: null,
    created_at: now,
    updated_at: now,
    completed_at: null,
  });

  // Matching params → recover submit with persisted 480p/1s.
  const recovered = await createVideoTask({
    input: {
      model: "minimax-h3",
      prompt: "cheap-clip",
      resolution: "480p",
      duration: 1,
    },
    requestId: "req_param_recover",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  assert(
    recovered.upstreamCalled &&
      submittedDuration === 1 &&
      submittedResolution === "480p" &&
      mem.getTask("user-a", "req_param_recover")?.reserved_credits === 1250,
    "Codex P1a: recovery submits persisted params"
  );

  // Different params on a fresh abandoned reservation → reject mismatch.
  const now2 = new Date().toISOString();
  mem.balances.set("user-a", 100_000 - 1250);
  mem.tasks.set(taskKey("user-a", "req_param_mismatch"), {
    id: "uuid_param_mismatch",
    request_id: "req_param_mismatch",
    user_id: "user-a",
    api_key_id: "key-a",
    tenant_id: null,
    provider: "video_grsai",
    model: "minimax-h3",
    upstream_task_id: null,
    status: "queued",
    prompt: "cheap-clip",
    resolution: "480p",
    duration: 1,
    reserved_credits: 1250,
    final_credits: 0,
    refunded_credits: 0,
    billing_status: "reserved",
    result_url: null,
    upstream_status: null,
    upstream_usage: null,
    needs_reconcile: false,
    reconcile_delta: null,
    error_code: null,
    error_message: null,
    submission_started_at: null,
    created_at: now2,
    updated_at: now2,
    completed_at: null,
  });
  let mismatch = false;
  try {
    await createVideoTask({
      input: {
        model: "minimax-h3",
        prompt: "expensive-clip",
        resolution: "1080p",
        duration: 10,
      },
      requestId: "req_param_mismatch",
      userId: "user-a",
      apiKeyId: "key-a",
    });
  } catch (e) {
    mismatch =
      e instanceof ApiError && e.code === "video_request_id_params_mismatch";
  }
  assert(
    mismatch &&
      mem.getTask("user-a", "req_param_mismatch")?.upstream_task_id == null,
    "Codex P1b: param mismatch on replay rejected"
  );
  __videoServiceTestSetDeps(null);
}

__videoServiceTestSetDeps(null);
process.env.TOKFAI_VIDEO_MINIMAX_H3_ENABLED = "true";

if (failed > 0) {
  console.error(FAIL);
  process.exit(1);
}
console.log(PASS);
process.exit(0);
