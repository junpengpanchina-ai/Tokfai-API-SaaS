import { Hono } from "hono";
import type { Context } from "hono";

import { ApiError } from "../errors.js";
import { recordAdminAuditLog } from "../lib/adminAuditLog.js";
import type { AdminUserContext } from "../middleware/requireAdminV1.js";
import { evaluateAdmission, verificationPolicy, type AdmissionSample } from "../verification/modelAdmission.js";
import { readAdmissionCampaign, recordAdmissionSample } from "../verification/verificationStore.js";

export const verificationRoutes = new Hono();

verificationRoutes.get("/v1/verification/policy", (c) => c.json(verificationPolicy()));

function adminContext(c: Context) {
  const adminUser = c.get("adminUser" as never) as AdminUserContext;
  const forwarded = c.req.header("x-forwarded-for");
  return {
    adminUser,
    ipAddress: forwarded ? (forwarded.split(",")[0]?.trim() ?? null) : (c.req.header("x-real-ip") ?? null),
    userAgent: c.req.header("user-agent") ?? null,
    idempotencyKey: (c.req.header("idempotency-key") ?? "").trim(),
  };
}

function sampleFrom(body: Record<string, unknown>): AdmissionSample {
  const pick = (key: string) => (body[key] === undefined ? undefined : Number(body[key]));
  return {
    attempts: pick("attempts"),
    successes: pick("successes"),
    ledgerMismatches: pick("ledger_mismatches"),
    duplicateCharges: pick("duplicate_charges"),
    unexpectedRefunds: pick("unexpected_refunds"),
    negativeMarginOrders: pick("negative_margin_orders"),
    backlog: pick("backlog"),
    marginRate: body.margin_rate === undefined ? undefined : body.margin_rate === null ? null : Number(body.margin_rate),
  };
}

export async function handleAdminVerificationCampaign(c: Context) {
  const modelId = c.req.param("modelId")?.trim() ?? "";
  if (!modelId) throw new ApiError({ status: 400, message: "Model id is required.", code: "missing_model_id" });
  const campaign = await readAdmissionCampaign(modelId);
  if (!campaign) throw new ApiError({ status: 404, message: "Verification campaign was not found.", code: "campaign_not_found" });
  return c.json({ data: { campaign, decision: evaluateAdmission(campaign) } });
}

export async function handleAdminVerificationSample(c: Context) {
  const modelId = c.req.param("modelId")?.trim() ?? "";
  if (!modelId) throw new ApiError({ status: 400, message: "Model id is required.", code: "missing_model_id" });
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    const result = await recordAdmissionSample(modelId, sampleFrom(body));
    const ctx = adminContext(c);
    await recordAdminAuditLog({
      actorUserId: ctx.adminUser.userId,
      actorEmail: ctx.adminUser.email,
      action: "model_verification_sample",
      resourceType: "model_verification_campaign",
      resourceId: modelId,
      requestPayload: body,
      status: "succeeded",
      resultPayload: {
        stage: result.decision.stage,
        public_enabled_allowed: result.decision.publicEnabledAllowed,
        reasons: result.decision.reasons,
      },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent,
      idempotencyKey: ctx.idempotencyKey || undefined,
    });
    return c.json({ data: result });
  } catch (error) {
    const code = error instanceof Error ? error.message : "verification_write_failed";
    const status = code === "invalid_sample" || code === "invalid_margin" ? 400 : 503;
    throw new ApiError({ status, message: "Verification sample was not recorded.", code });
  }
}
