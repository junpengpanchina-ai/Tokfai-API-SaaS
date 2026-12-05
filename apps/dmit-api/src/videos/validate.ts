import { ApiError } from "../errors.js";
import {
  VIDEO_MODEL_MINIMAX_H3,
  VIDEO_DURATION_LIMITS,
  isVideoResolution,
  priceCreditsForVideo,
  type VideoResolution,
} from "./videoPricing.js";
import type { VideoCreateInput } from "./types.js";

const UNSUPPORTED_MEDIA_KEYS = [
  "image",
  "images",
  "image_url",
  "image_urls",
  "reference_image",
  "reference_images",
  "audio",
  "audio_url",
  "video",
  "video_url",
  "reference_video",
  "first_frame",
  "last_frame",
  "start_frame",
  "end_frame",
] as const;

export function assertMinimaxH3Only(model: string): void {
  const normalized = String(model ?? "")
    .trim()
    .toLowerCase();
  if (normalized !== VIDEO_MODEL_MINIMAX_H3) {
    throw new ApiError({
      status: 400,
      message: `Model \`${normalized || model}\` is not supported on /v1/videos. Only minimax-h3 is available.`,
      code: "video_model_not_available",
      type: "invalid_request_error",
      publicMessage: "当前仅支持 minimax-h3 视频模型。",
    });
  }
}

export function assertNoUnsupportedMediaFields(
  body: Record<string, unknown>
): void {
  for (const key of UNSUPPORTED_MEDIA_KEYS) {
    if (body[key] !== undefined && body[key] !== null) {
      throw new ApiError({
        status: 400,
        message: `Field \`${key}\` is not supported in TOK-VIDEO-01A (text-to-video only).`,
        code: "video_feature_not_supported",
        type: "invalid_request_error",
        publicMessage: "本版本仅支持纯文本生成视频。",
      });
    }
  }
}

export function parseVideoCreateBody(body: unknown): VideoCreateInput {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw ApiError.badRequest(
      "Request body must be a JSON object.",
      "invalid_body"
    );
  }

  const raw = body as Record<string, unknown>;
  assertNoUnsupportedMediaFields(raw);

  const model =
    typeof raw.model === "string" ? raw.model.trim() : VIDEO_MODEL_MINIMAX_H3;
  assertMinimaxH3Only(model);

  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
  if (!prompt) {
    throw ApiError.badRequest("prompt is required.", "invalid_prompt");
  }

  const resolutionRaw =
    typeof raw.resolution === "string" ? raw.resolution.trim() : "";
  if (!isVideoResolution(resolutionRaw)) {
    throw new ApiError({
      status: 400,
      message: "resolution must be one of: 480p, 768p, 1080p.",
      code: "invalid_resolution",
      type: "invalid_request_error",
    });
  }
  const resolution = resolutionRaw as VideoResolution;

  const duration =
    typeof raw.duration === "number"
      ? raw.duration
      : typeof raw.duration === "string"
        ? Number(raw.duration)
        : NaN;

  if (!Number.isInteger(duration) || duration < 1) {
    throw new ApiError({
      status: 400,
      message: "duration must be a positive integer (seconds).",
      code: "invalid_duration",
      type: "invalid_request_error",
    });
  }

  const limits = VIDEO_DURATION_LIMITS[resolution];
  if (duration > limits.max) {
    throw new ApiError({
      status: 400,
      message: `${resolution} duration must be between ${limits.min} and ${limits.max} seconds.`,
      code: "invalid_duration",
      type: "invalid_request_error",
      publicMessage:
        resolution === "1080p"
          ? "1080p 最长支持 10 秒。"
          : "480p/768p 最长支持 15 秒。",
    });
  }

  const requestId =
    typeof raw.request_id === "string" && raw.request_id.trim()
      ? raw.request_id.trim()
      : undefined;

  if (requestId && !/^[A-Za-z0-9._-]{6,80}$/.test(requestId)) {
    throw ApiError.badRequest(
      "request_id must be 6–80 chars of [A-Za-z0-9._-].",
      "invalid_request_id"
    );
  }

  return {
    model: VIDEO_MODEL_MINIMAX_H3,
    prompt,
    resolution,
    duration,
    requestId,
  };
}

export function computeReservedCredits(input: VideoCreateInput): number {
  return priceCreditsForVideo({
    model: input.model,
    resolution: input.resolution,
    durationSeconds: input.duration,
  });
}
