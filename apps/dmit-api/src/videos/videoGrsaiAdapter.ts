/**
 * TOK-VIDEO-01A — isolated video upstream adapter.
 * Uses VIDEO_GRSAI_API_BASE / VIDEO_GRSAI_API_KEY only.
 * Must never import or call chat/image GRSAI helpers.
 */

import { ApiError } from "../errors.js";
import { log } from "../logger.js";
import { VIDEO_PROVIDER_ID } from "./types.js";
import type { VideoResolution } from "./videoPricing.js";

export type VideoUpstreamSubmitResult = {
  upstreamTaskId: string;
  upstreamStatus: string | null;
  raw: Record<string, unknown>;
};

export type VideoUpstreamPollResult = {
  status: "processing" | "succeeded" | "failed" | "timeout";
  upstreamStatus: string | null;
  resultUrl: string | null;
  usage: {
    duration?: number;
    resolution?: string;
    credits?: number;
  } | null;
  errorCode: string | null;
  errorMessage: string | null;
  raw: Record<string, unknown>;
};

export type VideoGrsaiAdapter = {
  /** Throws before any reserve/submit when video upstream env is missing. */
  assertConfigured?: () => void;
  submitTextToVideo: (args: {
    model: string;
    prompt: string;
    resolution: VideoResolution;
    duration: number;
    requestId: string;
  }) => Promise<VideoUpstreamSubmitResult>;
  pollResult: (args: {
    upstreamTaskId: string;
    requestId: string;
  }) => Promise<VideoUpstreamPollResult>;
};

function readVideoBase(): string {
  const raw = String(process.env.VIDEO_GRSAI_API_BASE ?? "")
    .trim()
    .replace(/\/+$/, "");
  return raw.replace(/\/v1$/i, "");
}

function readVideoApiKey(): string {
  return String(process.env.VIDEO_GRSAI_API_KEY ?? "").trim();
}

/** Public preflight — call before reserving credits so missing env never freezes balance. */
export function assertVideoUpstreamConfigured(): { base: string; apiKey: string } {
  const base = readVideoBase();
  const apiKey = readVideoApiKey();
  if (!base || !apiKey) {
    throw new ApiError({
      status: 503,
      message: "Video upstream is not configured.",
      code: "video_upstream_not_configured",
      type: "server_error",
      publicMessage: "视频上游未配置，请稍后重试。",
    });
  }
  return { base, apiKey };
}

function assertVideoEnvConfigured(): { base: string; apiKey: string } {
  return assertVideoUpstreamConfigured();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractUpstreamId(parsed: Record<string, unknown>): string | null {
  const data = asRecord(parsed.data);
  const candidates = [
    parsed.id,
    parsed.task_id,
    parsed.taskId,
    data?.id,
    data?.task_id,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return null;
}

function extractResultUrl(parsed: Record<string, unknown>): string | null {
  const results = parsed.results;
  if (Array.isArray(results) && results.length > 0) {
    const first = asRecord(results[0]);
    if (first && typeof first.url === "string" && first.url.trim()) {
      return first.url.trim();
    }
  }
  const data = asRecord(parsed.data);
  if (data) {
    const nested = extractResultUrl(data);
    if (nested) return nested;
  }
  if (typeof parsed.url === "string" && parsed.url.trim()) {
    return parsed.url.trim();
  }
  return null;
}

function extractUsage(
  parsed: Record<string, unknown>
): VideoUpstreamPollResult["usage"] {
  const usage = asRecord(parsed.usage) ?? asRecord(asRecord(parsed.data)?.usage);
  if (!usage) return null;
  return {
    duration:
      typeof usage.duration === "number"
        ? usage.duration
        : typeof usage.duration === "string"
          ? Number(usage.duration)
          : undefined,
    resolution:
      typeof usage.resolution === "string" ? usage.resolution : undefined,
    credits:
      typeof usage.credits === "number"
        ? usage.credits
        : typeof usage.credits === "string"
          ? Number(usage.credits)
          : undefined,
  };
}

function mapUpstreamStatus(raw: string | null | undefined): VideoUpstreamPollResult["status"] {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (
    !s ||
    s === "pending" ||
    s === "queued" ||
    s === "processing" ||
    s === "running" ||
    s === "in_progress"
  ) {
    return "processing";
  }
  if (
    s === "succeeded" ||
    s === "success" ||
    s === "completed" ||
    s === "done"
  ) {
    return "succeeded";
  }
  if (s === "timeout" || s === "timed_out") return "timeout";
  if (
    s === "failed" ||
    s === "error" ||
    s === "cancelled" ||
    s === "canceled" ||
    s === "rejected"
  ) {
    return "failed";
  }
  return "processing";
}

async function fetchJson(
  url: string,
  init: RequestInit,
  requestId: string
): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    log.warn("video_upstream_transport_error", {
      requestId,
      provider: VIDEO_PROVIDER_ID,
      code: "video_upstream_transport_error",
      message: err instanceof Error ? err.message : "transport error",
    });
    throw new ApiError({
      status: 502,
      message: "Video upstream transport error.",
      code: "video_upstream_transport_error",
      type: "upstream_error",
    });
  }

  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
  } catch {
    parsed = { raw: text.slice(0, 200) };
  }

  if (!res.ok) {
    log.warn("video_upstream_http_error", {
      requestId,
      provider: VIDEO_PROVIDER_ID,
      status: res.status,
      code: "video_upstream_error",
    });
    throw new ApiError({
      status: 502,
      message: "Video upstream request failed.",
      code: "video_upstream_error",
      type: "upstream_error",
      upstreamStatus: res.status,
    });
  }

  return asRecord(parsed) ?? {};
}

export function createVideoGrsaiAdapter(
  overrides?: Partial<VideoGrsaiAdapter>
): VideoGrsaiAdapter {
  const real: VideoGrsaiAdapter = {
    assertConfigured() {
      assertVideoEnvConfigured();
    },
    async submitTextToVideo(args) {
      const { base, apiKey } = assertVideoEnvConfigured();
      const url = `${base}/v1/api/generate`;
      const body = {
        model: args.model,
        prompt: args.prompt,
        resolution: args.resolution,
        duration: args.duration,
        replyType: "json",
      };
      const parsed = await fetchJson(
        url,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "X-Request-Id": args.requestId,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60_000),
        },
        args.requestId
      );

      const upstreamTaskId = extractUpstreamId(parsed);
      if (!upstreamTaskId) {
        throw new ApiError({
          status: 502,
          message: "Video upstream returned no task id.",
          code: "video_upstream_invalid_response",
          type: "upstream_error",
        });
      }

      return {
        upstreamTaskId,
        upstreamStatus:
          typeof parsed.status === "string" ? parsed.status : "processing",
        raw: parsed,
      };
    },

    async pollResult(args) {
      const { base, apiKey } = assertVideoEnvConfigured();
      const url = `${base}/v1/api/result?id=${encodeURIComponent(args.upstreamTaskId)}`;
      const parsed = await fetchJson(
        url,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "X-Request-Id": args.requestId,
          },
          signal: AbortSignal.timeout(30_000),
        },
        args.requestId
      );

      const upstreamStatus =
        typeof parsed.status === "string"
          ? parsed.status
          : typeof asRecord(parsed.data)?.status === "string"
            ? String(asRecord(parsed.data)!.status)
            : null;
      const status = mapUpstreamStatus(upstreamStatus);
      const resultUrl = extractResultUrl(parsed);
      const usage = extractUsage(parsed);

      // Success without a result URL is a field anomaly, not an upstream
      // terminal failure. Callers must keep credits reserved.
      if (status === "succeeded" && !resultUrl) {
        log.warn("video_upstream_invalid_response", {
          requestId: args.requestId,
          provider: VIDEO_PROVIDER_ID,
          upstream_task_id: args.upstreamTaskId,
          upstreamStatus,
          code: "video_upstream_invalid_response",
        });
        throw new ApiError({
          status: 502,
          message: "Video upstream succeeded without a result URL.",
          code: "video_upstream_invalid_response",
          type: "upstream_error",
        });
      }

      return {
        status,
        upstreamStatus,
        resultUrl,
        usage,
        errorCode:
          status === "failed" || status === "timeout"
            ? "video_upstream_failed"
            : null,
        errorMessage:
          status === "failed" || status === "timeout"
            ? "Video generation failed upstream."
            : null,
        raw: parsed,
      };
    },
  };

  return { ...real, ...overrides };
}

export const defaultVideoGrsaiAdapter = createVideoGrsaiAdapter();
