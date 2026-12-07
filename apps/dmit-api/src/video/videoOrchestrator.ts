import {
  applyPoll,
  publicCredits,
  refundJob,
  reservePoints,
  validateVariantForCall,
  type UpstreamPoll,
  type VideoJob,
  type VideoLedgerEntry,
  type VideoVariant,
} from "./videoMachine.js";
import { hashPrompt, type VideoGenerateRequest, type VideoPollResult, type VideoSubmitResult } from "./videoGrsaiAdapter.js";

export type VideoCreateCommand = VideoGenerateRequest & {
  userId: string;
  apiKeyId: string | null;
  idempotencyKey: string;
  variant: VideoVariant;
  requestId: string;
};

export type VideoAccount = {
  balance: number;
  ledger: VideoLedgerEntry[];
  usage: Array<{ job_id: string; credits_charged: number; status: string }>;
};

export type VideoStore = {
  findByIdempotency(userId: string, key: string): Promise<VideoJob | null>;
  insertReserved(job: VideoJob, account: VideoAccount): Promise<VideoJob>;
  save(job: VideoJob, ledger: VideoLedgerEntry[], usage: { credits_charged: number; status: string } | null, account: VideoAccount): Promise<VideoJob>;
  listOpen(limit: number): Promise<VideoJob[]>;
  get(id: string): Promise<VideoJob | null>;
  withLock<T>(id: string, run: () => Promise<T>): Promise<T>;
};

export type VideoUpstream = {
  submit(input: VideoGenerateRequest, requestId: string): Promise<VideoSubmitResult>;
  poll(upstreamJobId: string, requestId: string): Promise<VideoPollResult>;
};

export class VideoFlowError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function assertCreateInput(command: VideoCreateCommand): void {
  const problem = validateVariantForCall(command.variant, command.duration, command.variant.model_type);
  if (problem) throw new VideoFlowError(problem);
  if (command.model.trim().toLowerCase() !== "minimax-h3" || command.variant.model_id !== "minimax-h3") {
    throw new VideoFlowError("model_not_video");
  }
  if (command.variant.resolution !== command.resolution) throw new VideoFlowError("variant_not_found");
  if (!command.prompt.trim()) throw new VideoFlowError("invalid_prompt");
  if (command.aspectRatio !== "portrait" && command.aspectRatio !== "landscape") throw new VideoFlowError("invalid_aspect_ratio");
  const first = Boolean(command.firstFrameUrl);
  const last = Boolean(command.lastFrameUrl);
  const image = Boolean(command.referenceImageUrl);
  const audio = Boolean(command.audioUrl);
  if (first && !command.variant.supports_first_frame) throw new VideoFlowError("first_frame_unsupported");
  if (image && !command.variant.supports_reference_image) throw new VideoFlowError("reference_unsupported");
  if (audio && !command.variant.supports_audio) throw new VideoFlowError("audio_unsupported");
  if (first !== last) throw new VideoFlowError("frames_must_pair");
  if (first && (image || audio)) throw new VideoFlowError("input_mode_conflict");
}

export async function createVideoJob(command: VideoCreateCommand, store: VideoStore, upstream: VideoUpstream, account: VideoAccount, now: Date): Promise<VideoJob> {
  if (!command.idempotencyKey.trim()) throw new VideoFlowError("missing_idempotency_key");
  return store.withLock(`${command.userId}:${command.idempotencyKey}`, async () => {
  const existing = await store.findByIdempotency(command.userId, command.idempotencyKey);
  if (existing) return existing;
  assertCreateInput(command);
  const points = reservePoints(command.variant, command.duration);
  if (account.balance < points) throw new VideoFlowError("insufficient_credits");
  const job: VideoJob = {
    id: command.requestId,
    user_id: command.userId,
    api_key_id: command.apiKeyId,
    model_id: command.variant.model_id,
    variant_id: command.variant.id,
    idempotency_key: command.idempotencyKey,
    provider: "grsai",
    upstream_job_id: null,
    status: "reserved",
    requested_duration_seconds: command.duration,
    billable_units: command.variant.sale_unit === "per_second" ? command.duration : 1,
    reserved_points: points,
    charged_points: 0,
    refunded_points: 0,
    result_url: null,
    result_expires_at: null,
    error_code: null,
    provider_status: null,
    progress: null,
    prompt_hash: hashPrompt(command.prompt),
    sale_unit: command.variant.sale_unit,
    sale_points_per_unit: command.variant.sale_points_per_unit,
    created_at: now.toISOString(),
    submitted_at: null,
    completed_at: null,
    failed_at: null,
    settled_at: null,
  };
  account.balance -= points;
  account.ledger.push({ type: "debit", amount: -points, reason: "video_reserve", reference_id: job.id });
  await store.insertReserved(job, account);
  try {
    const submitted = await upstream.submit(command, command.requestId);
    const next: VideoJob = {
      ...job,
      status: "submitted",
      upstream_job_id: submitted.upstreamJobId,
      provider_status: submitted.providerStatus,
      submitted_at: now.toISOString(),
    };
    return await store.save(next, [], null, account);
  } catch (error) {
    const definite = Boolean(error && typeof error === "object" && (error as { definite?: boolean }).definite);
    if (!definite) {
      const review: VideoJob = { ...job, status: "manual_review", error_code: "upstream_submit_unknown" };
      return store.save(review, [], null, account);
    }
    const refunded = refundJob(job, "failed", "video_submit_failed", now);
    account.balance += refunded.ledger.reduce((sum, row) => sum + row.amount, 0);
    account.ledger.push(...refunded.ledger);
    account.usage.push({ job_id: job.id, credits_charged: 0, status: "failed" });
    return store.save(refunded.job, [], { credits_charged: 0, status: "failed" }, account);
  }
  });
}

export async function reconcileOne(job: VideoJob, upstream: VideoUpstream, store: VideoStore, account: VideoAccount, now: Date): Promise<VideoJob> {
  if (!job.upstream_job_id) return job;
  let poll: VideoPollResult;
  try {
    poll = await upstream.poll(job.upstream_job_id, job.id);
  } catch {
    return job;
  }
  return store.withLock(job.id, async () => {
    const fresh = (await store.get(job.id)) ?? job;
    const applied = applyPoll(fresh, poll as UpstreamPoll, now);
    const changed = applied.ledger.length > 0 || applied.job.status !== fresh.status || applied.job.progress !== fresh.progress;
    if (!changed) return fresh;
    for (const entry of applied.ledger) {
      if (entry.type === "refund") account.balance += entry.amount;
    }
    account.ledger.push(...applied.ledger);
    const terminal = applied.job.status === "succeeded" || applied.job.status === "failed" || applied.job.status === "blocked" || applied.job.status === "timed_out";
    const usage = terminal ? { credits_charged: applied.job.charged_points, status: applied.job.status === "succeeded" ? "succeeded" : "failed" } : null;
    if (usage && !account.usage.some((row) => row.job_id === job.id && row.status === usage.status)) {
      account.usage.push({ job_id: job.id, ...usage });
    }
    return store.save(applied.job, applied.ledger, usage, account);
  });
}

export function creditsOf(job: VideoJob) {
  return publicCredits(job);
}
