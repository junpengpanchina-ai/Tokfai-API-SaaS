/**
 * TOK-VIDEO-01A — wrappers around reserve / settle / release RPCs.
 */

import { ApiError } from "../errors.js";
import { supabase } from "../supabase.js";
import type { VideoGenerationTaskRow, VideoTaskStatus } from "./types.js";

function asTask(payload: unknown): VideoGenerationTaskRow | null {
  if (!payload || typeof payload !== "object") return null;
  const task = (payload as { task?: unknown }).task ?? payload;
  if (!task || typeof task !== "object") return null;
  return task as VideoGenerationTaskRow;
}

function isInsufficient(error: { code?: string; message?: string }): boolean {
  const code = String(error.code ?? "");
  const msg = String(error.message ?? "").toLowerCase();
  return code === "P0001" || msg.includes("insufficient_credits");
}

export type ReserveVideoCreditsResult = {
  task: VideoGenerationTaskRow;
  idempotentReplay: boolean;
  balanceAfter: number | null;
};

export async function reserveVideoCredits(args: {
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
}): Promise<ReserveVideoCreditsResult> {
  const { data, error } = await supabase().rpc("reserve_video_credits", {
    p_request_id: args.requestId,
    p_user_id: args.userId,
    p_api_key_id: args.apiKeyId,
    p_provider: args.provider,
    p_model: args.model,
    p_prompt: args.prompt,
    p_resolution: args.resolution,
    p_duration: args.duration,
    p_reserved_credits: args.reservedCredits,
    p_tenant_id: args.tenantId ?? null,
  });

  if (error) {
    if (isInsufficient(error)) {
      throw new ApiError({
        status: 402,
        message: "Insufficient credits.",
        code: "insufficient_credits",
        type: "billing_error",
        publicMessage: "算力积分不足，请充值后再试。",
      });
    }
    const msg = String(error.message ?? "").toLowerCase();
    if (
      msg.includes("video_request_id_conflict") ||
      String(error.code ?? "") === "23514"
    ) {
      throw new ApiError({
        status: 409,
        message: "request_id already used by another account.",
        code: "video_request_id_conflict",
        type: "invalid_request_error",
      });
    }
    throw ApiError.internal(
      `reserve_video_credits failed: ${error.message}`,
      "video_reserve_failed"
    );
  }

  const payload = (data ?? {}) as Record<string, unknown>;
  const task = asTask(payload);
  if (!task) {
    throw ApiError.internal(
      "reserve_video_credits returned no task.",
      "video_reserve_empty"
    );
  }

  return {
    task,
    idempotentReplay: Boolean(payload.idempotent_replay),
    balanceAfter:
      typeof payload.balance_after === "number"
        ? payload.balance_after
        : payload.balance_after != null
          ? Number(payload.balance_after)
          : null,
  };
}

export async function settleVideoTask(args: {
  requestId: string;
  finalCredits: number;
  resultUrl?: string | null;
  upstreamStatus?: string | null;
  upstreamUsage?: Record<string, unknown> | null;
  needsReconcile?: boolean;
  reconcileDelta?: number | null;
}): Promise<{ task: VideoGenerationTaskRow; idempotentReplay: boolean }> {
  const { data, error } = await supabase().rpc("settle_video_task", {
    p_request_id: args.requestId,
    p_final_credits: args.finalCredits,
    p_result_url: args.resultUrl ?? null,
    p_upstream_status: args.upstreamStatus ?? null,
    p_upstream_usage: args.upstreamUsage ?? null,
    p_needs_reconcile: args.needsReconcile ?? false,
    p_reconcile_delta: args.reconcileDelta ?? null,
  });

  if (error) {
    throw ApiError.internal(
      `settle_video_task failed: ${error.message}`,
      "video_settle_failed"
    );
  }

  const payload = (data ?? {}) as Record<string, unknown>;
  const task = asTask(payload);
  if (!task) {
    throw ApiError.internal(
      "settle_video_task returned no task.",
      "video_settle_empty"
    );
  }

  return {
    task,
    idempotentReplay: Boolean(payload.idempotent_replay),
  };
}

export async function releaseVideoCredits(args: {
  requestId: string;
  status?: Extract<VideoTaskStatus, "failed" | "timeout">;
  errorCode?: string | null;
  errorMessage?: string | null;
}): Promise<{ task: VideoGenerationTaskRow; idempotentReplay: boolean }> {
  const { data, error } = await supabase().rpc("release_video_credits", {
    p_request_id: args.requestId,
    p_status: args.status ?? "failed",
    p_error_code: args.errorCode ?? null,
    p_error_message: args.errorMessage ?? null,
  });

  if (error) {
    throw ApiError.internal(
      `release_video_credits failed: ${error.message}`,
      "video_release_failed"
    );
  }

  const payload = (data ?? {}) as Record<string, unknown>;
  const task = asTask(payload);
  if (!task) {
    throw ApiError.internal(
      "release_video_credits returned no task.",
      "video_release_empty"
    );
  }

  return {
    task,
    idempotentReplay: Boolean(payload.idempotent_replay),
  };
}
