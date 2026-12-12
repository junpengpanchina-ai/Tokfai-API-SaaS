import { supabase } from "../supabase.js";
import {
  applyAdmissionSample,
  emptyCampaign,
  evaluateAdmission,
  type AdmissionCampaign,
  type AdmissionDecision,
  type AdmissionSample,
} from "./modelAdmission.js";

type CampaignRow = {
  model_id: string;
  successes: number;
  attempts: number;
  ledger_mismatches: number;
  duplicate_charges: number;
  unexpected_refunds: number;
  negative_margin_orders: number;
  backlog: number;
  margin_rate: number | string | null;
};

function num(value: number | string | null | undefined): number {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function fromRow(row: CampaignRow): AdmissionCampaign {
  return {
    modelId: row.model_id,
    successes: num(row.successes),
    attempts: num(row.attempts),
    ledgerMismatches: num(row.ledger_mismatches),
    duplicateCharges: num(row.duplicate_charges),
    unexpectedRefunds: num(row.unexpected_refunds),
    negativeMarginOrders: num(row.negative_margin_orders),
    backlog: num(row.backlog),
    marginRate: row.margin_rate == null ? null : num(row.margin_rate),
  };
}

function missingTable(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return error.code === "42P01" || error.code === "PGRST205" || (error.message ?? "").includes("model_verification_campaigns");
}

export async function readAdmissionCampaign(modelId: string): Promise<AdmissionCampaign | null> {
  const { data, error } = await supabase()
    .from("model_verification_campaigns")
    .select("model_id, successes, attempts, ledger_mismatches, duplicate_charges, unexpected_refunds, negative_margin_orders, backlog, margin_rate")
    .eq("model_id", modelId)
    .maybeSingle();
  if (missingTable(error)) return null;
  if (error) throw new Error("verification_read_failed");
  if (!data) return null;
  return fromRow(data as CampaignRow);
}

export async function admissionPublishBlock(modelId: string): Promise<string | null> {
  try {
    const campaign = await readAdmissionCampaign(modelId);
    if (!campaign) return null;
    const decision = evaluateAdmission(campaign);
    if (decision.publicEnabledAllowed) return null;
    return decision.reasons.find((reason) => reason !== "margin_below_warning" && reason !== "success_rate_below_scaled") ?? "admission_not_public";
  } catch {
    return null;
  }
}

async function saveCampaign(campaign: AdmissionCampaign): Promise<void> {
  const { error } = await supabase().from("model_verification_campaigns").upsert({
    model_id: campaign.modelId,
    successes: campaign.successes,
    attempts: campaign.attempts,
    ledger_mismatches: campaign.ledgerMismatches,
    duplicate_charges: campaign.duplicateCharges,
    unexpected_refunds: campaign.unexpectedRefunds,
    negative_margin_orders: campaign.negativeMarginOrders,
    backlog: campaign.backlog,
    margin_rate: campaign.marginRate,
    updated_at: new Date().toISOString(),
  });
  if (error) throw new Error(missingTable(error) ? "verification_store_unavailable" : "verification_write_failed");
}

export async function recordAdmissionSample(modelId: string, sample: AdmissionSample): Promise<{ campaign: AdmissionCampaign; decision: AdmissionDecision }> {
  const current = (await readAdmissionCampaign(modelId)) ?? emptyCampaign(modelId);
  const campaign = applyAdmissionSample(current, sample);
  await saveCampaign(campaign);
  return { campaign, decision: evaluateAdmission(campaign) };
}
