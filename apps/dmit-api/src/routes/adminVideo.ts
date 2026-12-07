import type { Context } from "hono";

import type { AdminUserContext } from "../middleware/requireAdminV1.js";
import {
  adminResolveVideoJob,
  createAdminVideoVariant,
  getAdminVideoDashboard,
  runVideoReconcileCycle,
  updateAdminVideoProfitPolicy,
  updateAdminVideoVariant,
} from "../video/videoDb.js";

function contextOf(c: Context) {
  const adminUser = c.get("adminUser" as never) as AdminUserContext;
  const forwarded = c.req.header("x-forwarded-for");
  return {
    adminUser,
    ipAddress: forwarded ? (forwarded.split(",")[0]?.trim() ?? null) : (c.req.header("x-real-ip") ?? null),
    userAgent: c.req.header("user-agent") ?? null,
    idempotencyKey: (c.req.header("idempotency-key") ?? c.req.header("Idempotency-Key") ?? "").trim(),
  };
}

export async function handleAdminVideoDashboard(c: Context) {
  return c.json({ data: await getAdminVideoDashboard() });
}

export async function handleAdminVideoVariantCreate(c: Context) {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  return c.json({ data: await createAdminVideoVariant(body, contextOf(c)) });
}

export async function handleAdminVideoVariantUpdate(c: Context) {
  const id = c.req.param("id")?.trim();
  if (!id) throw new Error("missing_variant_id");
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  return c.json({ data: await updateAdminVideoVariant(id, body, contextOf(c)) });
}

export async function handleAdminVideoJobResolve(c: Context) {
  const id = c.req.param("id")?.trim();
  if (!id) throw new Error("missing_job_id");
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const action = c.req.param("action") === "settle" ? "settle" : "refund";
  return c.json({ data: await adminResolveVideoJob(id, action, body, contextOf(c)) });
}

export async function handleAdminVideoProfitPolicy(c: Context) {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  return c.json({ data: await updateAdminVideoProfitPolicy(body, contextOf(c)) });
}

export async function handleAdminVideoReconcile(c: Context) {
  return c.json({ data: await runVideoReconcileCycle() });
}
