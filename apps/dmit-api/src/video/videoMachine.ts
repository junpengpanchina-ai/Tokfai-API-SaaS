/** Video unit economics and job transitions. No I/O and no unit guessing. */

export const VIDEO_POINTS_PER_RMB = 10_000;
export const VIDEO_RESULT_TTL_MS = 2 * 60 * 60 * 1000;
export const VIDEO_UPSTREAM_TIMEOUT_MS = 2 * 60 * 60 * 1000;

export type VideoSaleUnit = "per_second" | "per_request";

export type VideoJobStatus =
  | "reserved"
  | "submitted"
  | "processing"
  | "succeeded"
  | "failed"
  | "blocked"
  | "timed_out"
  | "refunded"
  | "manual_review";

export type VideoVariant = {
  id: string;
  model_id: string;
  variant_key: string;
  provider: "grsai";
  resolution: "480p" | "768p" | "1080p";
  min_duration_seconds: number;
  max_duration_seconds: number;
  supports_text: boolean;
  supports_first_frame: boolean;
  supports_reference_image: boolean;
  supports_audio: boolean;
  sale_unit: VideoSaleUnit;
  sale_points_per_unit: number;
  enabled: boolean;
  model_type: string | null;
};

export type VideoLedgerEntry = {
  type: "debit" | "refund";
  amount: number;
  reason: string;
  reference_id: string;
};

export type VideoJob = {
  id: string;
  user_id: string;
  api_key_id: string | null;
  model_id: string;
  variant_id: string;
  idempotency_key: string;
  provider: "grsai";
  upstream_job_id: string | null;
  status: VideoJobStatus;
  requested_duration_seconds: number;
  billable_units: number;
  reserved_points: number;
  charged_points: number;
  refunded_points: number;
  result_url: string | null;
  result_expires_at: string | null;
  error_code: string | null;
  provider_status: string | null;
  progress: number | null;
  prompt_hash: string;
  sale_unit: VideoSaleUnit;
  sale_points_per_unit: number;
  created_at: string;
  submitted_at: string | null;
  completed_at: string | null;
  failed_at: string | null;
  settled_at: string | null;
};

export type UpstreamPoll = {
  status: "running" | "succeeded" | "failed" | "violation" | "unknown";
  progress: number | null;
  resultUrl: string | null;
  durationSeconds: number | null;
  error: string | null;
};

export function ceilPoints(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("invalid_points");
  }
  return Math.ceil(value);
}

export function reservePoints(variant: Pick<VideoVariant, "sale_unit" | "sale_points_per_unit">, durationSeconds: number): number {
  if (!(variant.sale_points_per_unit > 0)) throw new Error("missing_sale_price");
  if (variant.sale_unit === "per_second") {
    if (!Number.isInteger(durationSeconds) || durationSeconds < 1) throw new Error("invalid_duration");
    return ceilPoints(variant.sale_points_per_unit * durationSeconds);
  }
  if (variant.sale_unit === "per_request") {
    return ceilPoints(variant.sale_points_per_unit);
  }
  throw new Error("mixed_sale_unit");
}

export function saleRmbPerUnit(points: number): number {
  return Math.round((points / VIDEO_POINTS_PER_RMB) * 1_000_000) / 1_000_000;
}

export function validateVariantForCall(variant: VideoVariant, durationSeconds: number, modelType: string | null): string | null {
  if (modelType !== "video") return "model_not_video";
  if (!variant.enabled) return "variant_disabled";
  if (!(variant.sale_points_per_unit > 0)) return "missing_sale_price";
  if (variant.sale_unit !== "per_second" && variant.sale_unit !== "per_request") return "mixed_sale_unit";
  if (!Number.isInteger(durationSeconds) || durationSeconds < variant.min_duration_seconds || durationSeconds > variant.max_duration_seconds) {
    return "invalid_duration";
  }
  return null;
}

export function chargedPointsForSuccess(job: Pick<VideoJob, "sale_unit" | "sale_points_per_unit" | "requested_duration_seconds" | "reserved_points">, actualDuration: number | null): number {
  if (job.sale_unit === "per_request") return job.reserved_points;
  const seconds = actualDuration == null ? job.requested_duration_seconds : actualDuration;
  if (!Number.isInteger(seconds) || seconds < 1) return job.reserved_points;
  const capped = Math.min(seconds, job.requested_duration_seconds);
  return Math.min(job.reserved_points, ceilPoints(job.sale_points_per_unit * capped));
}

const TERMINAL = new Set<VideoJobStatus>(["succeeded", "failed", "blocked", "timed_out", "refunded"]);

export function applyPoll(job: VideoJob, poll: UpstreamPoll, now: Date): { job: VideoJob; ledger: VideoLedgerEntry[] } {
  if (TERMINAL.has(job.status) || job.status === "manual_review") {
    return { job, ledger: [] };
  }
  const submitted = Date.parse(job.submitted_at ?? job.created_at);
  if (poll.status === "running" && Number.isFinite(submitted) && now.getTime() - submitted >= VIDEO_UPSTREAM_TIMEOUT_MS) {
    return refundJob(job, "timed_out", "video_timed_out", now);
  }
  if (poll.status === "running") {
    return {
      job: { ...job, status: "processing", provider_status: "running", progress: poll.progress },
      ledger: [],
    };
  }
  if (poll.status === "violation") {
    return {
      job: { ...job, status: "manual_review", provider_status: "violation", error_code: "video_violation_unconfirmed" },
      ledger: [],
    };
  }
  if (poll.status === "failed") return refundJob(job, "failed", "video_upstream_failed", now);
  if (poll.status === "succeeded") {
    if (!poll.resultUrl) {
      return {
        job: { ...job, status: "manual_review", provider_status: "succeeded", error_code: "missing_result_url" },
        ledger: [],
      };
    }
    return settleJob(job, poll.resultUrl, poll.durationSeconds, now);
  }
  return {
    job: { ...job, status: "manual_review", provider_status: poll.status, error_code: "upstream_status_unknown" },
    ledger: [],
  };
}

export function settleJob(job: VideoJob, resultUrl: string, actualDuration: number | null, now: Date): { job: VideoJob; ledger: VideoLedgerEntry[] } {
  if (job.settled_at || job.status === "succeeded") return { job, ledger: [] };
  if (!resultUrl) {
    return { job: { ...job, status: "manual_review", error_code: "missing_result_url" }, ledger: [] };
  }
  const charged = chargedPointsForSuccess(job, actualDuration);
  const refund = job.reserved_points - charged - job.refunded_points;
  const ledger: VideoLedgerEntry[] = [];
  if (refund > 0) {
    ledger.push({ type: "refund", amount: refund, reason: "video_settle_difference", reference_id: job.id });
  }
  return {
    job: {
      ...job,
      status: "succeeded",
      charged_points: charged,
      refunded_points: job.refunded_points + Math.max(0, refund),
      result_url: resultUrl,
      result_expires_at: new Date(now.getTime() + VIDEO_RESULT_TTL_MS).toISOString(),
      completed_at: now.toISOString(),
      settled_at: now.toISOString(),
      provider_status: "succeeded",
      error_code: null,
    },
    ledger,
  };
}

export function refundJob(job: VideoJob, status: "failed" | "blocked" | "timed_out", errorCode: string, now: Date): { job: VideoJob; ledger: VideoLedgerEntry[] } {
  if (job.status === "succeeded" || job.settled_at) return { job, ledger: [] };
  const remaining = job.reserved_points - job.refunded_points - job.charged_points;
  if (remaining <= 0 || job.status === "failed" || job.status === "blocked" || job.status === "timed_out" || job.status === "refunded") {
    return { job, ledger: [] };
  }
  return {
    job: {
      ...job,
      status,
      charged_points: 0,
      refunded_points: job.reserved_points,
      failed_at: now.toISOString(),
      settled_at: now.toISOString(),
      error_code: errorCode,
    },
    ledger: [{ type: "refund", amount: remaining, reason: `video_${status}`, reference_id: job.id }],
  };
}

export function publicCredits(job: VideoJob): { credits_reserved: number; credits_charged: number; credits_refunded: number } {
  const terminal = job.status === "succeeded" || job.status === "failed" || job.status === "blocked" || job.status === "timed_out" || job.status === "refunded";
  return {
    credits_reserved: job.reserved_points,
    credits_charged: terminal ? job.charged_points : 0,
    credits_refunded: terminal ? job.refunded_points : 0,
  };
}
