/**
 * Env is applied before any DMIT module loads. Self-test forces disposable
 * peppers so a shell with production secrets cannot be hashed into output.
 * Operator mode never invents TOKEN_PEPPER or an encryption secret.
 */

const operator =
  process.argv.includes("--id") || process.argv.includes("--rollback");
const explicitSelfTest = process.argv.includes("--self-test");

if (operator && explicitSelfTest) {
  console.error("self-test cannot be combined with --id or --rollback");
  console.log("TOKFAI_API_KEY_LEGACY_RECOVERY_FAIL");
  process.exit(2);
}

function fillIfMissing(name: string, value: string) {
  if (!process.env[name]?.trim()) process.env[name] = value;
}

if (!operator) {
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_JWT_SECRET = "unit_test_jwt_secret_32_chars_minimum";
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.TOKEN_PEPPER = "unit_test_pepper_value_32_chars_min";
  process.env.TOKFAI_KEY_ENCRYPTION_SECRET = "unit_test_encryption_secret_32chars";
  process.env.GRSAI_API_KEY = "unit";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_unit";
  delete process.env.TOKFAI_LEGACY_KEY_ENCRYPTION_SECRET;
} else {
  fillIfMissing("SUPABASE_JWT_SECRET", "operator_jwt_placeholder_32_chars_min");
  fillIfMissing("GRSAI_API_KEY", "unused");
  fillIfMissing("STRIPE_WEBHOOK_SECRET", "whsec_unused");
  const required = [
    "SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "TOKEN_PEPPER",
    "TOKFAI_KEY_ENCRYPTION_SECRET",
  ];
  if (!process.argv.includes("--rollback")) {
    required.push("TOKFAI_LEGACY_KEY_ENCRYPTION_SECRET");
  }
  const missing = required.filter((name) => !process.env[name]?.trim());
  if (missing.length > 0) {
    console.error(`missing env: ${missing.join(",")}`);
    console.log("TOKFAI_API_KEY_LEGACY_RECOVERY_FAIL");
    process.exit(2);
  }
}

await import("./api-key-legacy-recovery-run.mts");
