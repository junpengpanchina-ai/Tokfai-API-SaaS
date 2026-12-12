/**
 * TOK-MODEL-VERIFICATION-FACTORY-01
 * Pure admission gates. No Supabase, no upstream, no paid call.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  ADMISSION_SAMPLE_SIZES,
  applyAdmissionSample,
  emptyCampaign,
  evaluateAdmission,
  HARD_GROSS_MARGIN,
  stageForSuccesses,
  WARN_GROSS_MARGIN,
} from "../apps/dmit-api/src/verification/modelAdmission.ts";

function campaign(successes: number, marginRate: number | null, extra: Partial<ReturnType<typeof emptyCampaign>> = {}) {
  return { ...emptyCampaign("new-model"), successes, attempts: successes, marginRate, ...extra };
}

const source = readFileSync(new URL("../apps/dmit-api/src/verification/modelAdmission.ts", import.meta.url), "utf8");
assert.equal(source.includes("modelPricing"), false);
assert.equal(source.includes("computePoints"), false);
assert.equal(source.includes("debit"), false);

assert.equal(HARD_GROSS_MARGIN, 0.3);
assert.equal(WARN_GROSS_MARGIN, 0.35);
assert.deepEqual(ADMISSION_SAMPLE_SIZES, [1, 10, 100, 1000]);
assert.equal(stageForSuccesses(0), "unverified");
assert.equal(stageForSuccesses(1), "verified_1");
assert.equal(stageForSuccesses(10), "verified_10");
assert.equal(stageForSuccesses(100), "verified_100");
assert.equal(stageForSuccesses(1000), "verified_1000");

const belowHard = evaluateAdmission(campaign(1000, 0.29));
assert.equal(belowHard.publicEnabledAllowed, false);
assert.ok(belowHard.reasons.includes("margin_below_hard_floor"));

const warning = evaluateAdmission(campaign(1000, 0.3));
assert.equal(warning.publicEnabledAllowed, true);
assert.equal(warning.warning, true);
assert.ok(warning.reasons.includes("margin_below_warning"));
assert.equal(warning.hardBlocked, false);

const clear = evaluateAdmission(campaign(1000, 0.35));
assert.equal(clear.publicEnabledAllowed, true);
assert.equal(clear.warning, false);
assert.equal(clear.circuitOpen, false);

for (const successes of [1, 10, 100]) {
  const early = evaluateAdmission(campaign(successes, 0.4));
  assert.equal(early.publicEnabledAllowed, false);
  assert.ok(early.reasons.includes("insufficient_samples"));
  assert.equal(early.stage, stageForSuccesses(successes));
}

for (const [field, reason] of [
  ["ledgerMismatches", "ledger_mismatch"],
  ["duplicateCharges", "duplicate_charge"],
  ["unexpectedRefunds", "unexpected_refund"],
] as const) {
  const tripped = evaluateAdmission(campaign(1000, 0.4, { [field]: 1 }));
  assert.equal(tripped.circuitOpen, true);
  assert.equal(tripped.publicEnabledAllowed, false);
  assert.ok(tripped.reasons.includes(reason));
}

assert.equal(evaluateAdmission(campaign(1000, 0.4, { backlog: 25 })).circuitOpen, false);
assert.equal(evaluateAdmission(campaign(1000, 0.4, { backlog: 26 })).reasons.includes("backlog"), true);

const progressed = applyAdmissionSample(emptyCampaign("new-model"), { successes: 1, attempts: 1, marginRate: 0.4 });
assert.equal(evaluateAdmission(progressed).stage, "verified_1");
assert.equal(evaluateAdmission(applyAdmissionSample(progressed, { successes: 9 })).stage, "verified_10");
assert.throws(() => applyAdmissionSample(progressed, { successes: -1 }), /invalid_sample/);

const adminSource = readFileSync(new URL("../apps/dmit-api/src/routes/adminModels.ts", import.meta.url), "utf8");
const storeSource = readFileSync(new URL("../apps/dmit-api/src/verification/verificationStore.ts", import.meta.url), "utf8");
assert.ok(adminSource.includes("admissionPublishBlock"));
assert.ok(storeSource.includes("evaluateAdmission"));
assert.equal(readFileSync(new URL("../apps/dmit-api/src/catalog/modelPricing.ts", import.meta.url), "utf8").includes("modelAdmission"), false);
assert.equal(readFileSync(new URL("../apps/dmit-api/src/lib/computePoints.ts", import.meta.url), "utf8").includes("modelAdmission"), false);

console.log("TOK_MODEL_VERIFICATION_FACTORY_UNIT_PASS");
