import { Hono } from "hono";

import { assertCapabilityAllowed } from "../capabilities/modelCapabilityPolicy.js";
import { ApiError } from "../errors.js";
import { log } from "../logger.js";
import { requireApiKey } from "../middleware/apiKey.js";
import type { VerifiedApiKey } from "../auth/apiKey.js";
import { parseVideoCreateBody } from "../videos/validate.js";
import {
  createVideoTask,
  getVideoTaskForUser,
} from "../videos/service.js";
import { isMinimaxH3VideoEnabled } from "../videos/types.js";

/**
 * TOK-VIDEO-01A/01B — /v1/videos (minimax-h3 text-to-video).
 * Auth: Tokfai API key only. Isolated from chat/responses/images.
 * POST gated by TOKFAI_VIDEO_MINIMAX_H3_ENABLED (default off).
 * GET of existing tasks remains available regardless of the flag.
 */
export const videoRoutes = new Hono();

videoRoutes.use("/v1/videos", requireApiKey);
videoRoutes.use("/v1/videos/*", requireApiKey);

function apiKeyOf(c: { get: (key: never) => unknown }): VerifiedApiKey {
  return c.get("apiKey" as never) as VerifiedApiKey;
}

videoRoutes.post("/v1/videos", async (c) => {
  // Capability gate before parsing cost-sensitive work / reserve.
  if (!isMinimaxH3VideoEnabled()) {
    throw new ApiError({
      status: 403,
      message: "Video generation for minimax-h3 is not enabled.",
      code: "capability_not_available",
      type: "invalid_request_error",
      publicMessage: "视频生成能力暂未开放。",
    });
  }

  const apiKey = apiKeyOf(c);
  const middlewareRequestId = c.get("requestId" as never) as string;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw ApiError.badRequest("Invalid JSON body.", "invalid_json");
  }

  const input = parseVideoCreateBody(body);
  assertCapabilityAllowed(input.model, "video_generation");

  const requestId = input.requestId ?? middlewareRequestId;

  log.info("video_generation_requested", {
    requestId,
    route: "/v1/videos",
    model: input.model,
    resolution: input.resolution,
    duration: input.duration,
  });

  const result = await createVideoTask({
    input,
    requestId,
    userId: apiKey.userId,
    apiKeyId: apiKey.apiKeyId,
    tenantId: apiKey.tenantId,
  });

  const status = result.idempotentReplay ? 200 : 202;
  return c.json(result.response, status);
});

videoRoutes.get("/v1/videos/:id", async (c) => {
  const apiKey = apiKeyOf(c);
  const id = c.req.param("id")?.trim();
  if (!id) {
    throw ApiError.badRequest("Video id is required.", "invalid_request_error");
  }

  const response = await getVideoTaskForUser({
    requestId: id,
    userId: apiKey.userId,
    syncUpstream: true,
  });

  return c.json(response);
});
