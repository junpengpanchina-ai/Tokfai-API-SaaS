import { randomUUID } from "node:crypto";

import { log } from "../logger.js";
import { supabase } from "../supabase.js";

export type AdminAuditStatus = "pending" | "succeeded" | "failed";

export type AuditWriteResult = {
  ok: boolean;
  duplicate: boolean;
  id: string | null;
};

function buildDefaultIdempotencyKey(action: string): string {
  const random = randomUUID().replace(/-/g, "").slice(0, 8);
  return `admin-models-${action}-${Date.now()}-${random}`.slice(0, 128);
}

function toJsonSafe(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

export async function recordAdminAuditLog(args: {
  actorUserId: string;
  actorEmail: string | null;
  action: string;
  resourceType: string;
  resourceId: string;
  requestPayload: Record<string, unknown>;
  status: AdminAuditStatus;
  resultPayload: Record<string, unknown>;
  ipAddress?: string | null;
  userAgent?: string | null;
  idempotencyKey?: string;
}): Promise<AuditWriteResult> {
  const idempotencyKey = (
    args.idempotencyKey?.trim() || buildDefaultIdempotencyKey(args.action)
  ).slice(0, 128);

  const { data, error } = await supabase()
    .from("admin_audit_logs")
    .insert({
      actor_user_id: args.actorUserId,
      actor_email: args.actorEmail?.trim() || "",
      action: args.action,
      resource_type: args.resourceType,
      resource_id: args.resourceId,
      idempotency_key: idempotencyKey,
      request_payload: toJsonSafe(args.requestPayload ?? {}),
      status: args.status,
      result_payload: toJsonSafe(args.resultPayload ?? {}),
      ip_address: args.ipAddress ?? null,
      user_agent: args.userAgent ?? null,
    })
    .select("id")
    .maybeSingle();

  if (error) {
    console.error("admin_audit_write_failed", {
      code: error.code,
      message: error.message,
      details: error.details,
      hint: error.hint,
      action: args.action,
      resourceType: args.resourceType,
      resourceId: args.resourceId,
    });
    log.error("admin_audit_write_failed", {
      code: "admin_audit_write_failed",
      message: error.message,
      route: `audit:${args.action}`,
    });
    return {
      ok: false,
      duplicate: error.code === "23505",
      id: null,
    };
  }

  return {
    ok: true,
    duplicate: false,
    id: typeof data?.id === "string" ? data.id : null,
  };
}

export async function completeAdminAuditLog(args: {
  actorUserId: string;
  idempotencyKey: string;
  resultPayload: Record<string, unknown>;
  claimToken?: string;
}): Promise<boolean> {
  let query = supabase()
    .from("admin_audit_logs")
    .update({
      status: "succeeded",
      result_payload: toJsonSafe(args.resultPayload),
      completed_at: new Date().toISOString(),
    })
    .eq("actor_user_id", args.actorUserId)
    .eq("idempotency_key", args.idempotencyKey);
  if (args.claimToken) {
    query = query
      .eq("status", "pending")
      .filter("result_payload->>claim_token", "eq", args.claimToken);
  }
  const { data, error } = await query.select("id");

  if (error || (args.claimToken && (!data || data.length !== 1))) {
    log.error("admin_audit_complete_failed", {
      code: "admin_audit_complete_failed",
      message: error?.message ?? "claim_token_mismatch",
      route: "audit:complete",
    });
    return false;
  }
  return true;
}

/** Compare-and-swap a bulk claim. The filter is the previous token or timestamp. */
export async function updateAdminAuditClaim(args: {
  actorUserId: string;
  idempotencyKey: string;
  expectedStatus: "pending" | "failed";
  expectedToken: string | null;
  expectedClaimedAt: string | null;
  nextStatus: "pending" | "failed";
  nextPayload: Record<string, unknown>;
}): Promise<boolean> {
  let query = supabase()
    .from("admin_audit_logs")
    .update({
      status: args.nextStatus,
      result_payload: toJsonSafe(args.nextPayload),
      completed_at: args.nextStatus === "failed" ? new Date().toISOString() : null,
    })
    .eq("actor_user_id", args.actorUserId)
    .eq("idempotency_key", args.idempotencyKey)
    .eq("status", args.expectedStatus);
  if (args.expectedToken) {
    query = query.filter("result_payload->>claim_token", "eq", args.expectedToken);
  }
  if (args.expectedClaimedAt) {
    query = query.filter("result_payload->>claimed_at", "eq", args.expectedClaimedAt);
  }
  if (!args.expectedToken && !args.expectedClaimedAt) {
    query = query.filter("result_payload->>claim_token", "is", "null");
  }
  const { data, error } = await query.select("id");
  if (error || !data || data.length !== 1) return false;
  return true;
}
