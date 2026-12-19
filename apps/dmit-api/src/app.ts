import { Hono } from "hono";

import { errorHandler, notFoundHandler } from "./middleware/error.js";
import { corsMiddleware } from "./middleware/cors.js";
import { requestIdMiddleware } from "./middleware/requestId.js";

import { healthRoutes } from "./routes/health.js";
import { keyRoutes } from "./routes/keys.js";
import { billingRoutes } from "./routes/billing.js";
import {
  handleStripeWebhook,
  legacyStripeWebhookRoutes,
  webhookRoutes,
} from "./routes/webhooks.js";
import { catalogRoutes } from "./routes/catalog.js";
import { modelRoutes } from "./routes/models.js";
import { chatRoutes } from "./routes/chat.js";
import { azureOpenAiRoutes } from "./routes/azureOpenAi.js";
import { responsesRoutes } from "./routes/responses.js";
import { geminiRoutes } from "./routes/gemini.js";
import { batchRoutes } from "./routes/batch.js";
import { imageRoutes } from "./routes/images.js";
import { videoRoutes } from "./routes/videos.js";
import { grsaiProxyRoutes } from "./routes/grsaiProxy.js";
import { verificationRoutes } from "./routes/verification.js";
import { startVideoReconciler } from "./video/videoDb.js";
import { visionRoutes } from "./routes/vision.js";
import { audioRoutes } from "./routes/audio.js";
import { adminRoutes } from "./routes/admin.js";
import { announcementRoutes } from "./routes/announcements.js";
import { meRoutes } from "./routes/me.js";
import { tenantRoutes } from "./routes/tenant.js";
import { registerDebugRoutes } from "./routes/debug.js";
import { adminAviationRoutes } from "./routes/adminAviation.js";

export function buildApp() {
  const app = new Hono();

  app.use("*", requestIdMiddleware);
  app.use("*", corsMiddleware);

  app.route("/", healthRoutes);
  app.route("/", tenantRoutes);
  app.route("/", keyRoutes);
  app.route("/v1/me", meRoutes);
  app.route("/", billingRoutes);
  app.post("/v1/webhooks/stripe", handleStripeWebhook);
  app.route("/v1/webhooks", webhookRoutes);
  app.route("/", legacyStripeWebhookRoutes);
  app.route("/", catalogRoutes);
  app.route("/", modelRoutes);
  app.route("/", announcementRoutes);
  app.route("/", chatRoutes);
  app.route("/", azureOpenAiRoutes);
  app.route("/", responsesRoutes);
  app.route("/", geminiRoutes);
  app.route("/", batchRoutes);
  app.route("/", imageRoutes);
  app.route("/", videoRoutes);
  app.route("/", grsaiProxyRoutes);
  app.route("/", verificationRoutes);
  startVideoReconciler();
  app.route("/", visionRoutes);
  app.route("/", audioRoutes);
  app.route("/admin/aviation", adminAviationRoutes);
  app.route("/admin", adminRoutes);
  // P10 — same admin auth surface under /v1/admin (provider-health + rest).
  app.route("/v1/admin", adminRoutes);

  registerDebugRoutes(app);

  app.notFound(notFoundHandler);
  app.onError(errorHandler);

  return app;
}
