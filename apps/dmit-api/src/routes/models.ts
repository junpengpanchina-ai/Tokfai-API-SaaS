import { Hono } from "hono";

import { listCatalogModels } from "../catalog/modelCatalog.js";
import { scrubPublicModelsPayload } from "../catalog/publicModelsListFilter.js";
import { listPublicVideoModels } from "../video/videoDb.js";
import { filterSyncedPublicModels } from "../proxy/grsaiProxyRuntime.js";
import { buildModelsListPayload, toCodexModelsList } from "./modelsListCompat.js";

/**
 * /v1/models — OpenAI-compatible public model listing (no auth).
 *
 * Compatibility aliases remain callable on chat routes but are never
 * advertised here. Final JSON is hard-scrubbed immediately before send.
 */
export const modelRoutes = new Hono();

modelRoutes.get("/v1/models", async (c) => {
  const payload = buildModelsListPayload(await filterSyncedPublicModels(await listCatalogModels()));
  try {
    const videos = await filterSyncedPublicModels(toCodexModelsList(await listPublicVideoModels()));
    payload.data.push(...videos);
    payload.models.push(...videos);
  } catch {
    // A video catalog failure must not hide the chat catalog.
  }
  // Last-mile scrub — final step before the response body is sent.
  return c.json(scrubPublicModelsPayload(payload));
});
