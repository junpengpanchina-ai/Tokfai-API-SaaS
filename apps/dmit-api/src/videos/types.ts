import type { VideoResolution } from "./videoPricing.js";

export type VideoTaskStatus =
  | "queued"
  | "submitting"
  | "processing"
  | "succeeded"
  | "failed"
  | "timeout"
  | "pending_reconciliation";

export type VideoBillingStatus = "none" | "reserved" | "settled" | "released";

export type VideoGenerationTaskRow = {
  id: string;
  request_id: string;
  user_id: string;
  api_key_id: string | null;
  tenant_id: string | null;
  provider: string;
  model: string;
  upstream_task_id: string | null;
  status: Exclude<VideoTaskStatus, "pending_reconciliation"> | string;
  prompt: string;
  resolution: VideoResolution | string;
  duration: number;
  reserved_credits: number | string;
  final_credits: number | string;
  refunded_credits: number | string;
  billing_status: VideoBillingStatus | string;
  result_url: string | null;
  upstream_status: string | null;
  upstream_usage: Record<string, unknown> | null;
  needs_reconcile: boolean;
  reconcile_delta: number | string | null;
  error_code: string | null;
  error_message: string | null;
  submission_started_at: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

export type VideoCreateInput = {
  model: string;
  prompt: string;
  resolution: VideoResolution;
  duration: number;
  requestId?: string;
};

export type VideoPublicTaskResponse = {
  id: string;
  object: "video.generation";
  model: string;
  status: VideoTaskStatus;
  prompt: string;
  resolution: string;
  duration: number;
  reserved_credits: number;
  final_credits: number;
  refunded_credits: number;
  billing_status: string;
  result_url: string | null;
  error: { code: string; message: string } | null;
  created_at: number;
  completed_at: number | null;
  needs_reconcile?: boolean;
};

export const VIDEO_PROVIDER_ID = "video_grsai" as const;
export const VIDEO_ENDPOINT = "/v1/videos" as const;

/** Production gray-release switch for minimax-h3 POST /v1/videos. Default off. */
export const VIDEO_MINIMAX_H3_ENABLED_ENV = "TOKFAI_VIDEO_MINIMAX_H3_ENABLED" as const;

export function isMinimaxH3VideoEnabled(): boolean {
  const raw = String(process.env[VIDEO_MINIMAX_H3_ENABLED_ENV] ?? "")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}
