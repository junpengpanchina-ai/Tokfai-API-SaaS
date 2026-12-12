import { Hono } from "hono";

import { getChatCaller, requireApiKeyOrSupabaseJwt } from "../middleware/chatAuth.js";
import { createCustomerVideo, getCustomerVideo } from "../video/videoDb.js";

export const videoRoutes = new Hono();

videoRoutes.use("/v1/videos/generations", requireApiKeyOrSupabaseJwt);
videoRoutes.use("/v1/videos/generations/*", requireApiKeyOrSupabaseJwt);

videoRoutes.post("/v1/videos/generations", async (c) => {
  const caller = getChatCaller(c);
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const idempotencyKey = c.req.header("idempotency-key") ?? c.req.header("Idempotency-Key") ?? "";
  const data = await createCustomerVideo({
    userId: caller.userId,
    apiKeyId: caller.apiKeyId,
    idempotencyKey: idempotencyKey.trim(),
    body,
  });
  return c.json(data, data.status === "reserved" || data.status === "submitted" ? 202 : 200);
});

videoRoutes.get("/v1/videos/generations/:id", async (c) => {
  const caller = getChatCaller(c);
  const data = await getCustomerVideo(caller.userId, c.req.param("id"));
  return c.json(data);
});
