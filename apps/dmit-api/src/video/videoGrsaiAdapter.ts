/**
 * Confirmed minimax-h3 client.
 * POST {base}/v1/api/generate and GET {base}/v1/api/result?id=
 */

import { createHash } from "node:crypto";

export type VideoGenerateRequest = {
  model: string;
  prompt: string;
  aspectRatio: "portrait" | "landscape";
  resolution: "480p" | "768p" | "1080p";
  duration: number;
  firstFrameUrl?: string | null;
  lastFrameUrl?: string | null;
  referenceImageUrl?: string | null;
  audioUrl?: string | null;
};

export type VideoSubmitResult = {
  upstreamJobId: string;
  providerStatus: string;
};

export type VideoPollResult = {
  status: "running" | "succeeded" | "failed" | "violation" | "unknown";
  progress: number | null;
  resultUrl: string | null;
  durationSeconds: number | null;
  error: string | null;
};

export type VideoFetcher = (url: string, init: RequestInit) => Promise<{ status: number; body: unknown }>;

const KNOWN = new Set(["running", "succeeded", "failed", "violation"]);

export function hashPrompt(prompt: string): string {
  return createHash("sha256").update(prompt).digest("hex");
}

export function buildGenerateBody(input: VideoGenerateRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: "minimax-h3",
    prompt: input.prompt,
    aspectRatio: input.aspectRatio,
    resolution: input.resolution,
    duration: input.duration,
    replyType: "async",
  };
  if (input.firstFrameUrl) {
    body.firstFrame = input.firstFrameUrl;
    if (input.lastFrameUrl) body.lastFrame = input.lastFrameUrl;
  } else if (input.referenceImageUrl) {
    body.images = [input.referenceImageUrl];
  }
  if (!input.firstFrameUrl && input.audioUrl) body.audios = [input.audioUrl];
  return body;
}

export function parseSubmit(body: unknown): VideoSubmitResult | null {
  if (!body || typeof body !== "object") return null;
  const row = body as Record<string, unknown>;
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (!id) return null;
  return { upstreamJobId: id, providerStatus: typeof row.status === "string" ? row.status : "running" };
}

export function parsePoll(body: unknown): VideoPollResult {
  if (!body || typeof body !== "object") {
    return { status: "unknown", progress: null, resultUrl: null, durationSeconds: null, error: null };
  }
  const row = body as Record<string, unknown>;
  const raw = typeof row.status === "string" ? row.status.trim().toLowerCase() : "";
  const status = KNOWN.has(raw) ? (raw as VideoPollResult["status"]) : "unknown";
  const results = Array.isArray(row.results) ? row.results : [];
  const first = results[0] && typeof results[0] === "object" ? (results[0] as Record<string, unknown>) : null;
  const url = first && typeof first.url === "string" && first.url.trim() ? first.url.trim() : null;
  const usage = row.usage && typeof row.usage === "object" ? (row.usage as Record<string, unknown>) : null;
  const duration = usage && typeof usage.duration === "number" && Number.isInteger(usage.duration) ? usage.duration : null;
  const progress = typeof row.progress === "number" ? row.progress : null;
  const error = typeof row.error === "string" ? row.error.slice(0, 300) : null;
  return { status, progress, resultUrl: url, durationSeconds: duration && duration > 0 ? duration : null, error };
}

export function createVideoGrsaiClient(args: { baseUrl: string; apiKey: string; fetcher?: VideoFetcher; timeoutMs?: number }) {
  const base = args.baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
  const fetcher = args.fetcher ?? defaultFetch;
  const timeoutMs = args.timeoutMs ?? 30_000;
  return {
    async submit(input: VideoGenerateRequest, requestId: string): Promise<VideoSubmitResult> {
      const response = await fetcher(`${base}/v1/api/generate`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${args.apiKey}`,
          "Content-Type": "application/json",
          "X-Request-Id": requestId,
        },
        body: JSON.stringify(buildGenerateBody(input)),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status < 200 || response.status >= 300) {
        throw Object.assign(new Error("video_upstream_rejected"), { code: "video_upstream_rejected", definite: true });
      }
      const parsed = parseSubmit(response.body);
      if (!parsed) throw Object.assign(new Error("video_upstream_invalid_response"), { code: "video_upstream_invalid_response", definite: true });
      return parsed;
    },
    async poll(upstreamJobId: string, requestId: string): Promise<VideoPollResult> {
      const response = await fetcher(`${base}/v1/api/result?id=${encodeURIComponent(upstreamJobId)}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${args.apiKey}`, "X-Request-Id": requestId },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status < 200 || response.status >= 300) {
        throw Object.assign(new Error("video_upstream_poll_failed"), { code: "video_upstream_poll_failed", definite: false });
      }
      return parsePoll(response.body);
    },
  };
}

async function defaultFetch(url: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, init);
  const text = await response.text();
  let body: unknown = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {};
  }
  return { status: response.status, body };
}

export function videoUpstreamConfigured(): boolean {
  return Boolean(process.env.VIDEO_GRSAI_API_BASE?.trim() && process.env.VIDEO_GRSAI_API_KEY?.trim());
}

export function videoGenerationEnabled(): boolean {
  const raw = String(process.env.TOKFAI_VIDEO_GENERATION_ENABLED ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}
