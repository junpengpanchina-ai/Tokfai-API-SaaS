/**
 * TOK-MODEL-VERIFICATION-FACTORY-01
 * Four call-count gates. No Supabase, no upstream, no paid call.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  ADMISSION_SAMPLE_SIZES,
  applyAdmissionSample,
  emptyCampaign,
  evaluateAdmission,
  HARD_GROSS_MARGIN,
  WARN_GROSS_MARGIN,
  type AdmissionCampaign,
} from "../apps/dmit-api/src/verification/modelAdmission.ts";

function campaign(partial: Partial<AdmissionCampaign> & Pick<AdmissionCampaign, "attempts" | "successes">): AdmissionCampaign {
  return { ...emptyCampaign("new-model"), marginRate: 0.4, backlog: 0, ...partial };
}

const source = readFileSync(new URL("../apps/dmit-api/src/verification/modelAdmission.ts", import.meta.url), "utf8");
assert.equal(source.includes("modelPricing"), false);
assert.equal(source.includes("computePoints"), false);
assert.equal(source.includes("debit"), false);
assert.equal(source.includes("successes < 1000"), false);
assert.equal(HARD_GROSS_MARGIN, 0.3);
assert.equal(WARN_GROSS_MARGIN, 0.35);
assert.deepEqual(ADMISSION_SAMPLE_SIZES, [1, 10, 100, 1000]);

const tier1 = evaluateAdmission(campaign({ attempts: 1, successes: 1 }));
assert.equal(tier1.stage, "verified_1");
assert.equal(tier1.internalVerified, true);
assert.equal(tier1.grayscaleAllowed, false);
assert.equal(tier1.publicEnabledAllowed, false);
assert.equal(tier1.maxConcurrency, 0);
assert.equal(tier1.ordersClosed, false);
assert.equal(tier1.countedBy, "calls");

const tier2 = evaluateAdmission(campaign({ attempts: 10, successes: 1 }));
assert.equal(tier2.stage, "verified_10");
assert.equal(tier2.internalVerified, true);
assert.equal(tier2.grayscaleAllowed, true);
assert.equal(tier2.publicEnabledAllowed, false);
assert.equal(tier2.maxConcurrency, 1);
assert.equal(evaluateAdmission(campaign({ attempts: 10, successes: 1, backlog: 1 })).grayscaleAllowed, false);

const tier3 = evaluateAdmission(campaign({ attempts: 100, successes: 98, marginRate: 0.3 }));
assert.equal(tier3.stage, "verified_100");
assert.equal(tier3.publicEnabledAllowed, true);
assert.equal(tier3.grayscaleAllowed, false);
assert.equal(tier3.maxConcurrency, 2);
assert.equal(tier3.warning, true);
assert.equal(tier3.hardBlocked, false);
assert.ok(tier3.reasons.includes("margin_below_warning"));
assert.equal(evaluateAdmission(campaign({ attempts: 100, successes: 97, marginRate: 0.4 })).publicEnabledAllowed, false);
assert.equal(evaluateAdmission(campaign({ attempts: 100, successes: 100, marginRate: 0.29 })).publicEnabledAllowed, false);
assert.equal(evaluateAdmission(campaign({ attempts: 100, successes: 100, marginRate: 0.35 })).warning, false);
assert.equal(evaluateAdmission(campaign({ attempts: 100, successes: 100, marginRate: 0.35 })).maxConcurrency, 2);

const tier4 = evaluateAdmission(campaign({ attempts: 1000, successes: 990, marginRate: 0.35 }));
assert.equal(tier4.stage, "verified_1000");
assert.equal(tier4.publicEnabledAllowed, true);
assert.equal(tier4.maxConcurrency, 10);
assert.equal(tier4.ordersClosed, false);
assert.equal(tier4.warning, false);
const shortOfScale = evaluateAdmission(campaign({ attempts: 1000, successes: 989, marginRate: 0.35 }));
assert.equal(shortOfScale.publicEnabledAllowed, true);
assert.equal(shortOfScale.maxConcurrency, 2);
assert.ok(shortOfScale.reasons.includes("success_rate_below_scaled"));

for (const [field, reason] of [
  ["ledgerMismatches", "ledger_mismatch"],
  ["duplicateCharges", "duplicate_charge"],
  ["unexpectedRefunds", "unexpected_refund"],
  ["negativeMarginOrders", "negative_margin"],
] as const) {
  const tripped = evaluateAdmission(campaign({ attempts: 1000, successes: 1000, marginRate: 0.4, [field]: 1 }));
  assert.equal(tripped.ordersClosed, true);
  assert.equal(tripped.circuitOpen, true);
  assert.equal(tripped.publicEnabledAllowed, false);
  assert.equal(tripped.maxConcurrency, 0);
  assert.ok(tripped.reasons.includes(reason));
}
assert.equal(evaluateAdmission(campaign({ attempts: 100, successes: 100, marginRate: -0.01 })).ordersClosed, true);

const progressed = applyAdmissionSample(emptyCampaign("new-model"), { attempts: 1, successes: 1, marginRate: 0.4 });
assert.equal(evaluateAdmission(progressed).stage, "verified_1");
assert.equal(evaluateAdmission(applyAdmissionSample(progressed, { attempts: 9, successes: 0, backlog: 0 })).maxConcurrency, 1);
assert.throws(() => applyAdmissionSample(progressed, { successes: -1 }), /invalid_sample/);

const adminSource = readFileSync(new URL("../apps/dmit-api/src/routes/adminModels.ts", import.meta.url), "utf8");
const storeSource = readFileSync(new URL("../apps/dmit-api/src/verification/verificationStore.ts", import.meta.url), "utf8");
assert.ok(adminSource.includes("alreadyPublic"));
assert.ok(adminSource.includes("!alreadyPublic"));
assert.ok(adminSource.includes("admissionPublishBlock"));
assert.ok(storeSource.includes("if (!campaign) return null"));
assert.equal(readFileSync(new URL("../apps/dmit-api/src/catalog/modelPricing.ts", import.meta.url), "utf8").includes("modelAdmission"), false);
assert.equal(readFileSync(new URL("../apps/dmit-api/src/lib/computePoints.ts", import.meta.url), "utf8").includes("modelAdmission"), false);

console.log(JSON.stringify({
  tier_1: { calls: 1, public: tier1.publicEnabledAllowed, concurrency: tier1.maxConcurrency, internal: tier1.internalVerified },
  tier_10: { calls: 10, public: tier2.publicEnabledAllowed, grayscale: tier2.grayscaleAllowed, concurrency: tier2.maxConcurrency },
  tier_100: { calls: 100, public: tier3.publicEnabledAllowed, warning: tier3.warning, concurrency: tier3.maxConcurrency },
  tier_1000: { calls: 1000, public: tier4.publicEnabledAllowed, concurrency: tier4.maxConcurrency },
}));
console.log("TOK_MODEL_VERIFICATION_FACTORY_UNIT_PASS");
