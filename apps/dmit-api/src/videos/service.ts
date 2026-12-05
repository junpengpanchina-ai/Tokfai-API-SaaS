/**
 * TOK-VIDEO-01A — video task orchestration (reserve → upstream → settle/release).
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
  markVideoTaskProcessing,
} from "./tasksDb.js";
import {
  createVideoGrsaiAdapter,
  type VideoGrsaiAdapter,
} from "./videoGrsaiAdapter.js";
import { computeReservedCredits } from "./validate.js";
import { buildPublicVideoTaskResponse } from "./publicResponse.js";
import {
  VIDEO_PROVIDER_ID,
  type VideoCreateInput,
  type VideoGenerationTaskRow,
  type VideoPublicTaskResponse,
} from "./types.js";

const DEFAULT_HARD_TIMEOUT_MS = 15 * 60 * 1000;

function hardTimeoutMs(): number {
  const raw = Number(process.env.VIDEO_TASK_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return DEFAULT_HARD_TIMEOUT_MS;
}

function num(value: number | string | null | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

export type VideoServiceDeps = {
  adapter: VideoGrsaiAdapter;
  reserve: typeof reserveVideoCredits;
  settle: typeof settleVideoTask;
  release: typeof releaseVideoCredits;
  loadOwned: typeof loadOwnedVideoTask;
  markProcessing: typeof markVideoTaskProcessing;
};

const defaultDeps: VideoServiceDeps = {
  adapter: createVideoGrsaiAdapter(),
  reserve: reserveVideoCredits,
  settle: settleVideoTask,
  release: releaseVideoCredits,
  loadOwned: loadOwnedVideoTask,
  markProcessing: markVideoTaskProcessing,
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
  // Prefer reserved amount as customer charge when upstream reports less? Contract:
  // "本轮以已预扣金额为客户扣费上限" — cap at reserved. If upstream less, still settle
  // reserved as the freeze conversion (no second debit). Keep reserved as final.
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
  const deps = activeDeps;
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

  if (reservedResult.idempotentReplay) {
    // Defense-in-depth: never return another user's task on replay.
    if (reservedResult.task.user_id !== args.userId) {
      throw new ApiError({
        status: 409,
        message: "request_id already used by another account.",
        code: "video_request_id_conflict",
        type: "invalid_request_error",
      });
    }

    // Recover abandoned queued reservation (process crash before upstream id saved).
    const abandoned =
      reservedResult.task.status === "queued" &&
      reservedResult.task.billing_status === "reserved" &&
      !reservedResult.task.upstream_task_id;

    if (!abandoned) {
      return {
        response: buildPublicVideoTaskResponse(reservedResult.task),
        idempotentReplay: true,
        upstreamCalled: false,
      };
    }

    const ageMs = Date.now() - Date.parse(reservedResult.task.created_at);
    if (Number.isFinite(ageMs) && ageMs > hardTimeoutMs()) {
      const released = await deps.release({
        requestId: args.requestId,
        status: "timeout",
        errorCode: "video_task_timeout",
        errorMessage: "Video generation timed out before upstream submit.",
      });
      return {
        response: buildPublicVideoTaskResponse(released.task),
        idempotentReplay: true,
        upstreamCalled: false,
      };
    }

    // Still within window — retry upstream submit once for this reserved task.
    return submitUpstreamAndMarkProcessing({
      deps,
      input: args.input,
      requestId: args.requestId,
      idempotentReplay: true,
    });
  }

  return submitUpstreamAndMarkProcessing({
    deps,
    input: args.input,
    requestId: args.requestId,
    idempotentReplay: false,
  });
}

async function submitUpstreamAndMarkProcessing(args: {
  deps: VideoServiceDeps;
  input: VideoCreateInput;
  requestId: string;
  idempotentReplay: boolean;
}): Promise<{
  response: VideoPublicTaskResponse;
  idempotentReplay: boolean;
  upstreamCalled: boolean;
}> {
  const { deps, input, requestId, idempotentReplay } = args;
  let submit;
  try {
    submit = await deps.adapter.submitTextToVideo({
      model: input.model,
      prompt: input.prompt,
      resolution: input.resolution,
      duration: input.duration,
      requestId,
    });
  } catch (err) {
    const code =
      err instanceof ApiError ? err.code ?? "video_upstream_error" : "video_upstream_error";
    const message =
      err instanceof ApiError
        ? err.publicMessage ?? err.message
        : "Video upstream submit failed.";

    const released = await deps.release({
      requestId,
      status: "failed",
      errorCode: code,
      errorMessage: message,
    });

    log.warn("video_upstream_submit_failed_released", {
      requestId,
      code,
      billing_status: released.task.billing_status,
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

  const processing = await deps.markProcessing({
    requestId,
    upstreamTaskId: submit.upstreamTaskId,
    upstreamStatus: submit.upstreamStatus,
  });

  return {
    response: buildPublicVideoTaskResponse(processing),
    idempotentReplay,
    upstreamCalled: true,
  };
}

function isPastHardTimeout(task: VideoGenerationTaskRow): boolean {
  const ageMs = Date.now() - Date.parse(task.created_at);
  return Number.isFinite(ageMs) && ageMs > hardTimeoutMs();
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

  // Abandoned queued reservation with no upstream id — timeout can release credits.
  if (!task.upstream_task_id) {
    if (
      task.billing_status === "reserved" &&
      isPastHardTimeout(task)
    ) {
      const released = await deps.release({
        requestId: task.request_id,
        status: "timeout",
        errorCode: "video_task_timeout",
        errorMessage: "Video generation timed out before upstream submit.",
      });
      return released.task;
    }
    return task;
  }

  // Always poll upstream first — never refund a completed job on late client poll.
  const poll = await deps.adapter.pollResult({
    upstreamTaskId: task.upstream_task_id,
    requestId: task.request_id,
  });

  if (poll.status === "succeeded") {
    return settleFromPoll(task, poll);
  }

  if (poll.status === "failed" || poll.status === "timeout") {
    const released = await deps.release({
      requestId: task.request_id,
      status: poll.status === "timeout" ? "timeout" : "failed",
      errorCode: poll.errorCode ?? "video_upstream_failed",
      errorMessage: poll.errorMessage ?? "Video generation failed.",
    });
    return released.task;
  }

  // Still processing upstream — only then apply local hard timeout.
  if (isPastHardTimeout(task)) {
    const released = await deps.release({
      requestId: task.request_id,
      status: "timeout",
      errorCode: "video_task_timeout",
      errorMessage: "Video generation timed out.",
    });
    return released.task;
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
      // Ownership already verified; sync failures should not leak other users' data.
      log.warn("video_poll_sync_failed", {
        requestId: args.requestId,
        code: err instanceof ApiError ? err.code : "video_poll_failed",
      });
    }
  }

  return buildPublicVideoTaskResponse(task);
}
