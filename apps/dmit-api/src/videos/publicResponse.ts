import type {
  VideoGenerationTaskRow,
  VideoPublicTaskResponse,
  VideoTaskStatus,
} from "./types.js";

function toNumber(value: number | string | null | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function toEpochSeconds(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  return Math.floor(ms / 1000);
}

function resolvePublicStatus(task: VideoGenerationTaskRow): VideoTaskStatus {
  // Ambiguous submitting with no upstream id → pending_reconciliation.
  if (
    task.status === "submitting" &&
    !task.upstream_task_id &&
    task.needs_reconcile
  ) {
    return "pending_reconciliation";
  }
  if (task.status === "submitting") {
    return "submitting";
  }
  return task.status as VideoTaskStatus;
}

export function buildPublicVideoTaskResponse(
  task: VideoGenerationTaskRow
): VideoPublicTaskResponse {
  const status = resolvePublicStatus(task);
  const error =
    task.error_code || task.error_message
      ? {
          code: task.error_code ?? "video_error",
          message: task.error_message ?? "Video generation failed.",
        }
      : null;

  return {
    id: task.request_id,
    object: "video.generation",
    model: task.model,
    status,
    prompt: task.prompt,
    resolution: String(task.resolution),
    duration: Number(task.duration),
    reserved_credits: toNumber(task.reserved_credits),
    final_credits: toNumber(task.final_credits),
    refunded_credits: toNumber(task.refunded_credits),
    billing_status: String(task.billing_status),
    result_url: task.result_url,
    error,
    created_at: toEpochSeconds(task.created_at) ?? 0,
    completed_at: toEpochSeconds(task.completed_at),
    ...(task.needs_reconcile ? { needs_reconcile: true } : {}),
  };
}
