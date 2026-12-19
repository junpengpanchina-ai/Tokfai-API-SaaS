import { Hono } from "hono";

import { getChatCaller, requireApiKeyOrSupabaseJwt } from "../middleware/chatAuth.js";
import { createProxyGeneration, listSeoCatalog, readProxyResult } from "../proxy/grsaiProxyRuntime.js";

export const grsaiProxyRoutes = new Hono();

grsaiProxyRoutes.use("/v1/api/generate", requireApiKeyOrSupabaseJwt);
grsaiProxyRoutes.use("/v1/api/result", requireApiKeyOrSupabaseJwt);

grsaiProxyRoutes.post("/v1/api/generate", async (c) => {
  const caller = getChatCaller(c);
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const idempotencyKey = (
    c.req.header("idempotency-key") ??
    c.req.header("Idempotency-Key") ??
    c.req.header("x-request-id") ??
    (typeof body.request_id === "string" ? body.request_id : "")
  ).trim();
  const data = await createProxyGeneration({
    userId: caller.userId,
    apiKeyId: caller.apiKeyId,
    idempotencyKey,
    body,
  });
  return c.json(data);
});

grsaiProxyRoutes.get("/v1/api/result", async (c) => {
  const caller = getChatCaller(c);
  const data = await readProxyResult({
    userId: caller.userId,
    id: c.req.query("id") ?? c.req.query("request_id") ?? "",
  });
  return c.json(data);
});

grsaiProxyRoutes.get("/v1/catalog/seo-models", async (c) => {
  return c.json({ data: await listSeoCatalog() });
});
