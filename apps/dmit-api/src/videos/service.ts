/**
 * TOK-VIDEO-01A/01B — video task orchestration (reserve → submit → settle/release).
 *
 * State: queued → submitting → processing → succeeded|failed|timeout
 * Tenant isolation: all billing/DB ops scoped by (user_id, request_id) or task UUID.
 */

import { ApiError } from "../errors.js";
import { log } from "../logger.js";
import {
  releaseVideoCredits,
  reserveVideoCredits,
  settleVideoTask,
} from "./billing.js";
import {
  loadOwnedVideoTask,
  markVideoTaskNeedsReconcile,
  markVideoTaskProcessing,
  markVideoTaskSubmitting,
} from "./tasksDb.js";
import {
  assertVideoUpstreamConfigured,
  createVideoGrsaiAdapter,
  type VideoGrsaiAdapter,
} from "./videoGrsaiAdapter.js";
import { computeReservedCredits } from "./validate.js";
import { isVideoResolution } from "./videoPricing.js";
import { buildPublicVideoTaskResponse } from "./publicResponse.js";
import {
  VIDEO_PROVIDER_ID,
  isMinimaxH3VideoEnabled,
  type VideoCreateInput,
  type VideoGenerationTaskRow,
  type VideoPublicTaskResponse,
} from "./types.js";

/** Local observation window — does NOT authorize auto-refund alone. */
const DEFAULT_OBSERVE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const UPSTREAM_ID_SAVE_ATTEMPTS = 3;
const UPSTREAM_ID_SAVE_RETRY_MS = 50;

function observeTimeoutMs(): number {
  const raw = Number(process.env.VIDEO_TASK_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return DEFAULT_OBSERVE_TIMEOUT_MS;
}

function num(value: number | string | null | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type VideoServiceDeps = {
  adapter: VideoGrsaiAdapter;
  reserve: typeof reserveVideoCredits;
  settle: typeof settleVideoTask;
  release: typeof releaseVideoCredits;
  loadOwned: typeof loadOwnedVideoTask;
  markSubmitting: typeof markVideoTaskSubmitting;
  markProcessing: typeof markVideoTaskProcessing;
  markNeedsReconcile: typeof markVideoTaskNeedsReconcile;
};

const defaultDeps: VideoServiceDeps = {
  adapter: createVideoGrsaiAdapter(),
  reserve: reserveVideoCredits,
  settle: settleVideoTask,
  release: releaseVideoCredits,
  loadOwned: loadOwnedVideoTask,
  markSubmitting: markVideoTaskSubmitting,
  markProcessing: markVideoTaskProcessing,
  markNeedsReconcile: markVideoTaskNeedsReconcile,
};

let activeDeps: VideoServiceDeps = defaultDeps;

/** Test-only dependency injection. */
export function __videoServiceTestSetDeps(
  overrides: Partial<VideoServiceDeps> | null
): void {
  activeDeps = overrides
    ? { ...defaultDeps, ...overrides }
    : { ...defaultDeps };
}

function reconcileUsage(args: {
  reserved: number;
  upstreamCredits: number | null | undefined;
}): { finalCredits: number; needsReconcile: boolean; reconcileDelta: number | null } {
  const upstream =
    typeof args.upstreamCredits === "number" && Number.isFinite(args.upstreamCredits)
      ? args.upstreamCredits
      : null;
  if (upstream == null) {
    return {
      finalCredits: args.reserved,
      needsReconcile: false,
      reconcileDelta: null,
    };
  }
  if (upstream > args.reserved) {
    return {
      finalCredits: args.reserved,
      needsReconcile: true,
      reconcileDelta: upstream - args.reserved,
    };
  }
  if (upstream < args.reserved) {
    return {
      finalCredits: args.reserved,
      needsReconcile: true,
      reconcileDelta: upstream - args.reserved,
    };
  }
  return {
    finalCredits: args.reserved,
    needsReconcile: false,
    reconcileDelta: null,
  };
}

function assertVideoCapabilityEnabled(): void {
  if (!isMinimaxH3VideoEnabled()) {
    throw new ApiError({
      status: 403,
      message: "Video generation for minimax-h3 is not enabled.",
      code: "capability_not_available",
      type: "invalid_request_error",
      publicMessage: "视频生成能力暂未开放。",
    });
  }
}

function isPastObserveTimeout(task: VideoGenerationTaskRow): boolean {
  const ageMs = Date.now() - Date.parse(task.created_at);
  return Number.isFinite(ageMs) && ageMs > observeTimeoutMs();
}

function neverEnteredSubmitting(task: VideoGenerationTaskRow): boolean {
  return (
    task.status === "queued" &&
    !task.upstream_task_id &&
    !task.submission_started_at
  );
}

function assertReplayMatchesPersistedTask(
  task: VideoGenerationTaskRow,
  input: VideoCreateInput
): void {
  const same =
    String(task.model).toLowerCase() === input.model.toLowerCase() &&
    String(task.prompt) === input.prompt &&
    String(task.resolution) === input.resolution &&
    Number(task.duration) === input.duration;
  if (!same) {
    throw new ApiError({
      status: 409,
      message:
        "request_id already reserved with different generation parameters.",
      code: "video_request_id_params_mismatch",
      type: "invalid_request_error",
      publicMessage: "同一 request_id 不能更换生成参数，请使用新的 request_id。",
    });
  }
}

function isAmbiguousSubmitting(task: VideoGenerationTaskRow): boolean {
  if (task.upstream_task_id) return false;
  if (task.billing_status === "released" || task.billing_status === "settled") {
    return false;
  }
  if (
    task.status === "succeeded" ||
    task.status === "failed" ||
    task.status === "timeout"
  ) {
    return false;
  }
  return task.status === "submitting" || Boolean(task.submission_started_at);
}

function persistedSubmitArgs(task: VideoGenerationTaskRow): {
  model: string;
  prompt: string;
  resolution: "480p" | "768p" | "1080p";
  duration: number;
  requestId: string;
} {
  const resolution = String(task.resolution);
  if (!isVideoResolution(resolution)) {
    throw new ApiError({
      status: 500,
      message: "Stored video task has an invalid resolution.",
      code: "video_task_invalid",
      type: "server_error",
    });
  }
  const duration = Number(task.duration);
  if (!Number.isInteger(duration) || duration < 1) {
    throw new ApiError({
      status: 500,
      message: "Stored video task has an invalid duration.",
      code: "video_task_invalid",
      type: "server_error",
    });
  }
  return {
    model: task.model,
    prompt: task.prompt,
    resolution,
    duration,
    requestId: task.request_id,
  };
}

async function saveUpstreamTaskIdWithRetry(args: {
  deps: VideoServiceDeps;
  task: VideoGenerationTaskRow;
  upstreamTaskId: string;
  upstreamStatus: string | null;
}): Promise<VideoGenerationTaskRow> {
  const { deps, task, upstreamTaskId, upstreamStatus } = args;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= UPSTREAM_ID_SAVE_ATTEMPTS; attempt++) {
    try {
      return await deps.markProcessing({
        taskId: task.id,
        userId: task.user_id,
        requestId: task.request_id,
        upstreamTaskId,
        upstreamStatus,
      });
    } catch (err) {
      lastErr = err;
      if (attempt < UPSTREAM_ID_SAVE_ATTEMPTS) {
        await sleep(UPSTREAM_ID_SAVE_RETRY_MS * attempt);
      }
    }
  }

  // P0: upstream accepted but local persist failed — never refund, never resubmit.
  log.error("video_upstream_id_persist_failed_p0", {
    severity: "P0",
    request_id: task.request_id,
    user_id: task.user_id,
    task_id: task.id,
    upstream_task_id: upstreamTaskId,
    attempts: UPSTREAM_ID_SAVE_ATTEMPTS,
    code: "video_upstream_id_persist_failed",
    error_code: "video_upstream_id_persist_failed",
  });

  try {
    await deps.markNeedsReconcile({
      taskId: task.id,
      userId: task.user_id,
      requestId: task.request_id,
      errorCode: "video_upstream_id_persist_failed",
      errorMessage:
        `Upstream accepted upstream_task_id=${upstreamTaskId} but saving it failed. Manual reconcile required.`,
    });
  } catch {
    log.error("video_upstream_id_persist_reconcile_mark_failed_p0", {
      severity: "P0",
      request_id: task.request_id,
      user_id: task.user_id,
      upstream_task_id: upstreamTaskId,
      code: "video_upstream_id_persist_failed",
      error_code: "video_needs_reconcile_mark_failed",
    });
  }

  throw new ApiError({
    status: 500,
    message: "Failed to persist upstream video task id.",
    code: "video_upstream_id_persist_failed",
    type: "server_error",
  });
}

async function submitUpstreamAndMarkProcessing(args: {
  deps: VideoServiceDeps;
  task: VideoGenerationTaskRow;
  idempotentReplay: boolean;
}): Promise<{
  response: VideoPublicTaskResponse;
  idempotentReplay: boolean;
  upstreamCalled: boolean;
}> {
  const { deps, task, idempotentReplay } = args;
  // Always submit the reserved task, never a later retry body.
  const submitArgs = persistedSubmitArgs(task);

  // Atomically claim queued → submitting before any upstream call.
  const claimed = await deps.markSubmitting({
    taskId: task.id,
    userId: task.user_id,
    requestId: task.request_id,
  });

  if (!claimed) {
    // Lost race or already past queued — reload and do not resubmit.
    const current = await deps.loadOwned({
      requestId: task.request_id,
      userId: task.user_id,
    });
    return {
      response: buildPublicVideoTaskResponse(current),
      idempotentReplay: true,
      upstreamCalled: false,
    };
  }

  let submit;
  try {
    submit = await deps.adapter.submitTextToVideo(submitArgs);
  } catch (err) {
    const code =
      err instanceof ApiError ? err.code ?? "video_upstream_error" : "video_upstream_error";
    const message =
      err instanceof ApiError
        ? err.publicMessage ?? err.message
        : "Video upstream submit failed.";

    // Local config rejection happens before any upstream HTTP call.
    // Release the reservation so a later retry is not stuck reconciling.
    if (code === "video_upstream_not_configured") {
      await deps.release({
        requestId: claimed.request_id,
        userId: claimed.user_id,
        status: "failed",
        errorCode: code,
        errorMessage: message,
      });
      log.warn("video_upstream_not_configured_released", {
        request_id: claimed.request_id,
        user_id: claimed.user_id,
        task_id: claimed.id,
        code,
        billing_status: "released",
      });
      throw err instanceof ApiError
        ? err
        : new ApiError({
            status: 503,
            message: "Video upstream is not configured.",
            code: "video_upstream_not_configured",
            type: "server_error",
          });
    }

    // Already in submitting without upstream id → ambiguous. No refund.
    const reconciled = await deps.markNeedsReconcile({
      taskId: claimed.id,
      userId: claimed.user_id,
      requestId: claimed.request_id,
      errorCode: code,
      errorMessage: message,
    });

    log.warn("video_upstream_submit_failed_needs_reconcile", {
      request_id: claimed.request_id,
      user_id: claimed.user_id,
      task_id: claimed.id,
      code,
      billing_status: reconciled.billing_status,
      needs_reconcile: true,
    });

    throw err instanceof ApiError
      ? err
      : new ApiError({
          status: 502,
          message: "Video upstream submit failed.",
          code: "video_upstream_error",
          type: "upstream_error",
        });
  }

  const processing = await saveUpstreamTaskIdWithRetry({
    deps,
    task: claimed,
    upstreamTaskId: submit.upstreamTaskId,
    upstreamStatus: submit.upstreamStatus,
  });

  return {
    response: buildPublicVideoTaskResponse(processing),
    idempotentReplay,
    upstreamCalled: true,
  };
}

export async function createVideoTask(args: {
  input: VideoCreateInput;
  requestId: string;
  userId: string;
  apiKeyId: string | null;
  tenantId?: string | null;
}): Promise<{
  response: VideoPublicTaskResponse;
  idempotentReplay: boolean;
  upstreamCalled: boolean;
}> {
  // Feature flag + upstream env checked before any credit reserve.
  assertVideoCapabilityEnabled();
  assertVideoUpstreamConfigured();

  const deps = activeDeps;
  // Missing video env must fail before reserve. The real adapter throws
  // video_upstream_not_configured; tests omit assertConfigured.
  deps.adapter.assertConfigured?.();
  const reserved = computeReservedCredits(args.input);
  if (reserved <= 0) {
    throw new ApiError({
      status: 400,
      message: "Unable to price video request.",
      code: "video_pricing_unavailable",
      type: "invalid_request_error",
    });
  }

  const reservedResult = await deps.reserve({
    requestId: args.requestId,
    userId: args.userId,
    apiKeyId: args.apiKeyId,
    provider: VIDEO_PROVIDER_ID,
    model: args.input.model,
    prompt: args.input.prompt,
    resolution: args.input.resolution,
    duration: args.input.duration,
    reservedCredits: reserved,
    tenantId: args.tenantId ?? null,
  });

  // Defense-in-depth ownership check.
  if (reservedResult.task.user_id !== args.userId) {
    throw new ApiError({
      status: 404,
      message: "Video generation not found.",
      code: "not_found",
      type: "invalid_request_error",
    });
  }

  if (reservedResult.idempotentReplay) {
    const task = reservedResult.task;

    // Same request_id retry must never create another upstream video once
    // an upstream id exists.
    if (task.upstream_task_id) {
      return {
        response: buildPublicVideoTaskResponse(task),
        idempotentReplay: true,
        upstreamCalled: false,
      };
    }

    // submitting (or submission started) without an upstream id is ambiguous.
    // Do not refund and do not submit again. Surface pending_reconciliation.
    if (isAmbiguousSubmitting(task)) {
      const reconciled = task.needs_reconcile
        ? task
        : await deps.markNeedsReconcile({
            taskId: task.id,
            userId: task.user_id,
            requestId: task.request_id,
            errorCode: "pending_reconciliation",
            errorMessage:
              "Video submission state is ambiguous; credits remain reserved pending reconciliation.",
          });
      return {
        response: buildPublicVideoTaskResponse(reconciled),
        idempotentReplay: true,
        upstreamCalled: false,
      };
    }

    // Stale queued that never entered submitting — release within observe window.
    if (neverEnteredSubmitting(task) && isPastObserveTimeout(task)) {
      const released = await deps.release({
        requestId: args.requestId,
        userId: args.userId,
        status: "timeout",
        errorCode: "video_task_timeout",
        errorMessage: "Video generation timed out before upstream submit.",
        requireUnsubmitted: true,
      });
      // Concurrent submit won the row lock — do not treat that as a refund.
      if (released.task.billing_status !== "released") {
        if (released.task.upstream_task_id) {
          return {
            response: buildPublicVideoTaskResponse(released.task),
            idempotentReplay: true,
            upstreamCalled: false,
          };
        }
        if (isAmbiguousSubmitting(released.task)) {
          const reconciled = released.task.needs_reconcile
            ? released.task
            : await deps.markNeedsReconcile({
                taskId: released.task.id,
                userId: released.task.user_id,
                requestId: released.task.request_id,
                errorCode: "pending_reconciliation",
                errorMessage:
                  "Video submission state is ambiguous; credits remain reserved pending reconciliation.",
              });
          return {
            response: buildPublicVideoTaskResponse(reconciled),
            idempotentReplay: true,
            upstreamCalled: false,
          };
        }
      }
      return {
        response: buildPublicVideoTaskResponse(released.task),
        idempotentReplay: true,
        upstreamCalled: false,
      };
    }

    // Still queued and never submitted — safe to retry submit once.
    // Reject a body that does not match the reserved job, then submit
    // the stored prompt / resolution / duration.
    if (neverEnteredSubmitting(task)) {
      assertReplayMatchesPersistedTask(task, args.input);
      assertVideoUpstreamConfigured();
      return submitUpstreamAndMarkProcessing({
        deps,
        task,
        idempotentReplay: true,
      });
    }

    return {
      response: buildPublicVideoTaskResponse(task),
      idempotentReplay: true,
      upstreamCalled: false,
    };
  }

  return submitUpstreamAndMarkProcessing({
    deps,
    task: reservedResult.task,
    idempotentReplay: false,
  });
}

async function settleFromPoll(
  task: VideoGenerationTaskRow,
  poll: Awaited<ReturnType<VideoGrsaiAdapter["pollResult"]>>
): Promise<VideoGenerationTaskRow> {
  const deps = activeDeps;
  const reserved = num(task.reserved_credits);
  const recon = reconcileUsage({
    reserved,
    upstreamCredits: poll.usage?.credits,
  });
  const settled = await deps.settle({
    requestId: task.request_id,
    userId: task.user_id,
    finalCredits: recon.finalCredits,
    resultUrl: poll.resultUrl,
    upstreamStatus: poll.upstreamStatus,
    upstreamUsage: poll.usage ? (poll.usage as Record<string, unknown>) : null,
    needsReconcile: recon.needsReconcile,
    reconcileDelta: recon.reconcileDelta,
  });
  return settled.task;
}

async function applyUpstreamPoll(
  task: VideoGenerationTaskRow
): Promise<VideoGenerationTaskRow> {
  const deps = activeDeps;
  if (task.status === "succeeded" || task.status === "failed" || task.status === "timeout") {
    return task;
  }

  // Ambiguous submitting without upstream id — never auto-refund.
  if (isAmbiguousSubmitting(task) && !task.upstream_task_id) {
    if (!task.needs_reconcile) {
      return deps.markNeedsReconcile({
        taskId: task.id,
        userId: task.user_id,
        requestId: task.request_id,
        errorCode: "pending_reconciliation",
        errorMessage:
          "Video submission state is ambiguous; credits remain reserved pending reconciliation.",
      });
    }
    return task;
  }

  // Queued and never entered submitting — safe to release after observe timeout.
  if (!task.upstream_task_id) {
    if (
      neverEnteredSubmitting(task) &&
      task.billing_status === "reserved" &&
      isPastObserveTimeout(task)
    ) {
      const released = await deps.release({
        requestId: task.request_id,
        userId: task.user_id,
        status: "timeout",
        errorCode: "video_task_timeout",
        errorMessage: "Video generation timed out before upstream submit.",
        requireUnsubmitted: true,
      });
      if (
        released.task.billing_status !== "released" &&
        !neverEnteredSubmitting(released.task)
      ) {
        return applyUpstreamPoll(released.task);
      }
      return released.task;
    }
    return task;
  }

  // Always poll Grsai first when upstream_task_id exists.
  let poll: Awaited<ReturnType<VideoGrsaiAdapter["pollResult"]>>;
  try {
    poll = await deps.adapter.pollResult({
      upstreamTaskId: task.upstream_task_id,
      requestId: task.request_id,
    });
  } catch (err) {
    const code =
      err instanceof ApiError ? err.code ?? "video_poll_failed" : "video_poll_failed";
    const message =
      err instanceof ApiError
        ? err.publicMessage ?? err.message
        : "Video upstream poll failed.";

    log.warn("video_poll_unresolved", {
      request_id: task.request_id,
      user_id: task.user_id,
      task_id: task.id,
      upstream_task_id: task.upstream_task_id,
      code,
      needs_reconcile: true,
      billing_status: "reserved",
      observe_timeout_exceeded: isPastObserveTimeout(task),
    });

    // Network / HTTP / malformed — keep reserved, mark needs_reconcile. No refund.
    if (!task.needs_reconcile) {
      return deps.markNeedsReconcile({
        taskId: task.id,
        userId: task.user_id,
        requestId: task.request_id,
        errorCode: code,
        errorMessage: message,
      });
    }
    return task;
  }

  if (poll.status === "succeeded") {
    return settleFromPoll(task, poll);
  }

  if (poll.status === "failed" || poll.status === "timeout") {
    // Only explicit upstream terminal failure/timeout may release credits.
    const released = await deps.release({
      requestId: task.request_id,
      userId: task.user_id,
      status: poll.status === "timeout" ? "timeout" : "failed",
      errorCode: poll.errorCode ?? "video_upstream_failed",
      errorMessage: poll.errorMessage ?? "Video generation failed.",
    });
    return released.task;
  }

  // Still processing (even past local observe timeout) — never auto-refund.
  if (isPastObserveTimeout(task)) {
    log.warn("video_observe_timeout_still_processing", {
      request_id: task.request_id,
      user_id: task.user_id,
      task_id: task.id,
      upstream_task_id: task.upstream_task_id,
      needs_reconcile: true,
    });
    if (!task.needs_reconcile) {
      return deps.markNeedsReconcile({
        taskId: task.id,
        userId: task.user_id,
        requestId: task.request_id,
        errorCode: "video_observe_timeout_still_processing",
        errorMessage:
          "Local observe window exceeded but upstream is still processing; credits remain reserved.",
      });
    }
  }

  return task;
}

export async function getVideoTaskForUser(args: {
  requestId: string;
  userId: string;
  syncUpstream?: boolean;
}): Promise<VideoPublicTaskResponse> {
  const deps = activeDeps;
  let task = await deps.loadOwned({
    requestId: args.requestId,
    userId: args.userId,
  });

  if (args.syncUpstream !== false) {
    try {
      task = await applyUpstreamPoll(task);
    } catch (err) {
      log.warn("video_poll_sync_failed", {
        request_id: args.requestId,
        user_id: args.userId,
        code: err instanceof ApiError ? err.code : "video_poll_failed",
      });
      // Best-effort mark reconcile on unexpected sync errors when upstream id exists.
      if (task.upstream_task_id && !task.needs_reconcile) {
        try {
          task = await deps.markNeedsReconcile({
            taskId: task.id,
            userId: task.user_id,
            requestId: task.request_id,
            errorCode:
              err instanceof ApiError ? err.code ?? "video_poll_failed" : "video_poll_failed",
            errorMessage:
              err instanceof Error ? err.message : "Video poll sync failed.",
          });
        } catch {
          // leave task as-is
        }
      }
    }
  }

  return buildPublicVideoTaskResponse(task);
}
