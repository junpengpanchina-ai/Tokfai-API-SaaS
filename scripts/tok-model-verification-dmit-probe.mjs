/**
 * TOK-MODEL-VERIFICATION-FACTORY-01
 * Unpaid probe. Never calls chat, image, or video generation.
 */
const base = (process.env.DMIT_BASE_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");

async function request(path, options = {}) {
  const response = await fetch(`${base}${path}`, options);
  const text = await response.text();
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {};
  }
  return { status: response.status, body };
}

const health = await request("/health");
const policy = await request("/v1/verification/policy");
const admin = await request("/admin/verification/models/minimax-h3/samples", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: "{}",
});
const report = {
  mode: "probe",
  paid_generation: false,
  health: health.status,
  policy_status: policy.status,
  hard_gross_margin: policy.body?.hard_gross_margin ?? null,
  warn_gross_margin: policy.body?.warn_gross_margin ?? null,
  stages: policy.body?.stages ?? null,
  admin_sample_status: admin.status,
};
console.log(JSON.stringify(report));
if (health.status !== 200 || policy.status !== 200 || admin.status === 404 || policy.body?.paid_generation !== false) {
  process.exit(1);
}
