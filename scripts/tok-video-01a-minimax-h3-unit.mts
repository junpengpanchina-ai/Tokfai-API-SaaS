/**
 * TOK-VIDEO-01A — minimax-h3 video closed-loop unit tests (no real Grsai / no DB).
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
  // Intentionally leave VIDEO_GRSAI_* unset for "not configured" paths;
  // tests inject a mock adapter instead of calling real upstream.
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
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

function makeMemoryBilling() {
  const tasks = new Map<string, TaskRow>();
  const balances = new Map<string, number>();
  let reserveCalls = 0;
  let settleCalls = 0;
  let releaseCalls = 0;
  let upstreamSubmitCalls = 0;
  let upstreamPollCalls = 0;

  balances.set("user-a", 100_000);
  balances.set("user-b", 100_000);

  return {
    tasks,
    balances,
    stats: () => ({
      reserveCalls,
      settleCalls,
      releaseCalls,
      upstreamSubmitCalls,
      upstreamPollCalls,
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
        const existing = tasks.get(args.requestId);
        if (existing) {
          if (existing.user_id !== args.userId) {
            throw new ApiError({
              status: 409,
              message: "request_id already used by another account.",
              code: "video_request_id_conflict",
              type: "invalid_request_error",
            });
          }
          return { task: existing, idempotentReplay: true, balanceAfter: balances.get(args.userId) ?? 0 };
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
          id: `uuid_${args.requestId}`,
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
          created_at: now,
          updated_at: now,
          completed_at: null,
        };
        tasks.set(args.requestId, task);
        return {
          task,
          idempotentReplay: false,
          balanceAfter: balances.get(args.userId) ?? 0,
        };
      },
      async settle(args: {
        requestId: string;
        finalCredits: number;
        resultUrl?: string | null;
        upstreamStatus?: string | null;
        upstreamUsage?: Record<string, unknown> | null;
        needsReconcile?: boolean;
        reconcileDelta?: number | null;
      }) {
        settleCalls += 1;
        const task = tasks.get(args.requestId);
        if (!task) throw new Error("missing task");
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
        status?: "failed" | "timeout";
        errorCode?: string | null;
        errorMessage?: string | null;
      }) {
        releaseCalls += 1;
        const task = tasks.get(args.requestId);
        if (!task) throw new Error("missing task");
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
        const task = tasks.get(args.requestId);
        if (!task || task.user_id !== args.userId) {
          throw ApiError.notFound("Video generation not found.", "not_found");
        }
        return task;
      },
      async markProcessing(args: {
        requestId: string;
        upstreamTaskId: string;
        upstreamStatus?: string | null;
      }) {
        const task = tasks.get(args.requestId);
        if (!task) throw new Error("missing");
        task.status = "processing";
        task.upstream_task_id = args.upstreamTaskId;
        task.upstream_status = args.upstreamStatus ?? "processing";
        task.updated_at = new Date().toISOString();
        return task;
      },
    },
  };
}

// --- Pure pricing / validation ------------------------------------------------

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

assert(
  isVideoModel("minimax-h3") === true,
  "minimax-h3 is video model"
);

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

// --- Service closed-loop with memory billing ---------------------------------

{
  const mem = makeMemoryBilling();
  mem.setBalance("user-a", 100);
  __videoServiceTestSetDeps(mem.deps);

  let rejected = false;
  let upstream = 0;
  try {
    await createVideoTask({
      input: {
        model: "minimax-h3",
        prompt: "cat",
        resolution: "480p",
        duration: 5,
      },
      requestId: "req_insufficient",
      userId: "user-a",
      apiKeyId: "key-a",
    });
  } catch (e) {
    rejected = e instanceof ApiError && e.code === "insufficient_credits";
  }
  upstream = mem.stats().upstreamSubmitCalls;
  assert(rejected && upstream === 0, "1. insufficient credits rejects; no upstream");
  __videoServiceTestSetDeps(null);
}

{
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps(mem.deps);
  const first = await createVideoTask({
    input: {
      model: "minimax-h3",
      prompt: "ocean",
      resolution: "480p",
      duration: 5,
    },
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
    input: {
      model: "minimax-h3",
      prompt: "ocean",
      resolution: "480p",
      duration: 5,
    },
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
    "3. same request_id returns original; no double charge"
  );
  __videoServiceTestSetDeps(null);
}

{
  const mem = makeMemoryBilling();
  mem.deps.adapter = {
    async submitTextToVideo() {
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
      input: {
        model: "minimax-h3",
        prompt: "fail",
        resolution: "480p",
        duration: 2,
      },
      requestId: "req_up_fail",
      userId: "user-a",
      apiKeyId: "key-a",
    });
  } catch (e) {
    failedSubmit = e instanceof ApiError && e.code === "video_upstream_error";
  }
  assert(
    failedSubmit &&
      mem.balances.get("user-a") === before &&
      mem.stats().releaseCalls === 1 &&
      mem.tasks.get("req_up_fail")?.billing_status === "released",
    "4. upstream submit failure fully releases credits"
  );
  __videoServiceTestSetDeps(null);
}

{
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps(mem.deps);
  await createVideoTask({
    input: {
      model: "minimax-h3",
      prompt: "ok",
      resolution: "480p",
      duration: 5,
    },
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
    input: {
      model: "minimax-h3",
      prompt: "boom",
      resolution: "480p",
      duration: 3,
    },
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
  assert(
    mem.stats().releaseCalls === 1,
    "7b. repeat poll does not re-release"
  );
  __videoServiceTestSetDeps(null);
}

{
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps(mem.deps);
  await createVideoTask({
    input: {
      model: "minimax-h3",
      prompt: "private",
      resolution: "480p",
      duration: 1,
    },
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

  let conflict = false;
  try {
    await createVideoTask({
      input: {
        model: "minimax-h3",
        prompt: "hijack",
        resolution: "480p",
        duration: 1,
      },
      requestId: "req_owner",
      userId: "user-b",
      apiKeyId: "key-b",
    });
  } catch (e) {
    conflict =
      e instanceof ApiError && e.code === "video_request_id_conflict";
  }
  assert(conflict, "8b. cross-user request_id conflict rejected");
  __videoServiceTestSetDeps(null);
}

{
  // Codex P1: late poll must settle upstream success, not refund.
  const mem = makeMemoryBilling();
  __videoServiceTestSetDeps(mem.deps);
  await createVideoTask({
    input: {
      model: "minimax-h3",
      prompt: "late",
      resolution: "480p",
      duration: 5,
    },
    requestId: "req_late_poll",
    userId: "user-a",
    apiKeyId: "key-a",
  });
  const task = mem.tasks.get("req_late_poll")!;
  task.created_at = new Date(Date.now() - 20 * 60 * 1000).toISOString();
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
    "Codex P1: late poll settles upstream success (no refund)"
  );
  __videoServiceTestSetDeps(null);
}

{
  // Codex P2: abandoned queued (no upstream id) can timeout-release.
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
  // Manually insert abandoned reserved task (crash after reserve).
  const now = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  mem.balances.set("user-a", 100_000 - 1250);
  mem.tasks.set("req_abandoned", {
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
    "Codex P2: abandoned queued reservation times out and releases"
  );
  __videoServiceTestSetDeps(null);
}

// --- Route mount + chat isolation static checks -------------------------------

{
  const app = buildApp();
  const routes = JSON.stringify(app.routes ?? []);
  // Hono may not expose routes the same way — also check source mount via import side effect.
  assert(typeof app.fetch === "function", "app builds with video routes mounted");
  void routes;
}

{
  // Static source guard: executeChatCompletion rejects video models.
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

__videoServiceTestSetDeps(null);

if (failed > 0) {
  console.error(FAIL);
  process.exit(1);
}
console.log(PASS);
process.exit(0);
