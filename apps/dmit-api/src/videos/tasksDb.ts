import { ApiError } from "../errors.js";
import { supabase } from "../supabase.js";
import type { VideoGenerationTaskRow } from "./types.js";

/**
 * Load a task owned by the caller. Always scopes by (user_id, request_id).
 */
export async function loadOwnedVideoTask(args: {
  requestId: string;
  userId: string;
}): Promise<VideoGenerationTaskRow> {
  const { data, error } = await supabase()
    .from("video_generation_tasks")
    .select("*")
    .eq("request_id", args.requestId)
    .eq("user_id", args.userId)
    .maybeSingle();

  if (error) {
    throw ApiError.internal(
      `Failed to load video task: ${error.message}`,
      "video_task_load_failed"
    );
  }

  if (!data) {
    throw ApiError.notFound("Video generation not found.", "not_found");
  }

  return data as VideoGenerationTaskRow;
}

/**
 * Atomically claim a queued reservation for upstream submit.
 * Locates by task UUID (preferred) or (user_id, request_id).
 * Never updates by request_id alone.
 */
export async function markVideoTaskSubmitting(args: {
  taskId: string;
  userId: string;
  requestId: string;
}): Promise<VideoGenerationTaskRow | null> {
  const now = new Date().toISOString();
  const { data, error } = await supabase()
    .from("video_generation_tasks")
    .update({
      status: "submitting",
      submission_started_at: now,
      updated_at: now,
    })
    .eq("id", args.taskId)
    .eq("user_id", args.userId)
    .eq("request_id", args.requestId)
    .eq("status", "queued")
    .is("upstream_task_id", null)
    .select("*")
    .maybeSingle();

  if (error) {
    throw ApiError.internal(
      `Failed to mark video task submitting: ${error.message}`,
      "video_task_update_failed"
    );
  }

  return (data as VideoGenerationTaskRow | null) ?? null;
}

/**
 * Persist upstream_task_id and move to processing.
 * Locates by task UUID + user_id — never by request_id alone.
 */
export async function markVideoTaskProcessing(args: {
  taskId: string;
  userId: string;
  requestId: string;
  upstreamTaskId: string;
  upstreamStatus?: string | null;
}): Promise<VideoGenerationTaskRow> {
  const { data, error } = await supabase()
    .from("video_generation_tasks")
    .update({
      status: "processing",
      upstream_task_id: args.upstreamTaskId,
      upstream_status: args.upstreamStatus ?? "processing",
      updated_at: new Date().toISOString(),
    })
    .eq("id", args.taskId)
    .eq("user_id", args.userId)
    .eq("request_id", args.requestId)
    .select("*")
    .single();

  if (error || !data) {
    throw ApiError.internal(
      `Failed to mark video task processing: ${error?.message ?? "unknown"}`,
      "video_task_update_failed"
    );
  }

  return data as VideoGenerationTaskRow;
}

/**
 * Mark ambiguous / poll-failure tasks for manual reconcile. No billing change.
 */
export async function markVideoTaskNeedsReconcile(args: {
  taskId: string;
  userId: string;
  requestId: string;
  errorCode?: string | null;
  errorMessage?: string | null;
}): Promise<VideoGenerationTaskRow> {
  const { data, error } = await supabase()
    .from("video_generation_tasks")
    .update({
      needs_reconcile: true,
      error_code: args.errorCode ?? "video_needs_reconcile",
      error_message:
        args.errorMessage ?? "Video task requires reconciliation.",
      updated_at: new Date().toISOString(),
    })
    .eq("id", args.taskId)
    .eq("user_id", args.userId)
    .eq("request_id", args.requestId)
    .select("*")
    .single();

  if (error || !data) {
    throw ApiError.internal(
      `Failed to mark video task needs_reconcile: ${error?.message ?? "unknown"}`,
      "video_task_update_failed"
    );
  }

  return data as VideoGenerationTaskRow;
}
