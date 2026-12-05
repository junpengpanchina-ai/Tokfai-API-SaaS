/**
 * TOK-VIDEO-01A — configurable minimax-h3 per-second credit rates.
 * Single source of truth for app pricing (DB seed only notes mode).
 */

export const VIDEO_MODEL_MINIMAX_H3 = "minimax-h3" as const;

export type VideoResolution = "480p" | "768p" | "1080p";

/** Credits charged per second of requested duration. Adjustable before go-live. */
export const MINIMAX_H3_CREDITS_PER_SECOND: Record<VideoResolution, number> = {
  "480p": 1250,
  "768p": 1750,
  "1080p": 3750,
};

export const VIDEO_DURATION_LIMITS: Record<
  VideoResolution,
  { min: number; max: number }
> = {
  "480p": { min: 1, max: 15 },
  "768p": { min: 1, max: 15 },
  "1080p": { min: 1, max: 10 },
};

export const SUPPORTED_VIDEO_RESOLUTIONS: readonly VideoResolution[] = [
  "480p",
  "768p",
  "1080p",
] as const;

export function isVideoResolution(value: string): value is VideoResolution {
  return (SUPPORTED_VIDEO_RESOLUTIONS as readonly string[]).includes(value);
}

export function creditsPerSecondForVideo(args: {
  model: string;
  resolution: VideoResolution;
}): number {
  const model = args.model.trim().toLowerCase();
  if (model !== VIDEO_MODEL_MINIMAX_H3) return 0;
  return MINIMAX_H3_CREDITS_PER_SECOND[args.resolution];
}

export function priceCreditsForVideo(args: {
  model: string;
  resolution: VideoResolution;
  durationSeconds: number;
}): number {
  const perSecond = creditsPerSecondForVideo({
    model: args.model,
    resolution: args.resolution,
  });
  if (perSecond <= 0) return 0;
  const duration = Math.max(0, Math.floor(args.durationSeconds));
  return perSecond * duration;
}

export function maxDurationForResolution(resolution: VideoResolution): number {
  return VIDEO_DURATION_LIMITS[resolution].max;
}
