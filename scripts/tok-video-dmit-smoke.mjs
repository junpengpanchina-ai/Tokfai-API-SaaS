/**
 * TOK-VIDEO-END-TO-END-01
 * Default is probe only. A paid generation requires every live variable.
 */
const base = (process.env.DMIT_BASE_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
const live = process.env.TOKFAI_VIDEO_SMOKE_LIVE === "1";
const probe = process.argv.includes("--probe") || !live;

function redact(value) {
  return String(value ?? "")
    .replace(/sk-tokfai_[A-Za-z0-9._-]+/g, "sk-tokfai_[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]");
}

async function request(path, options = {}) {
  const response = await fetch(`${base}${path}`, options);
  const text = await response.text();
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: "unparsed" };
  }
  return { status: response.status, body };
}

async function probeVideo() {
  const health = await request("/health");
  const unauthenticated = await request("/v1/videos/generations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  const report = {
    mode: "probe",
    health: health.status,
    video_route_status: unauthenticated.status,
    paid_generation: false,
  };
  const key = process.env.TOKFAI_TEST_API_KEY?.trim();
  if (key) {
    const models = await request("/v1/models");
    const rows = Array.isArray(models.body?.data) ? models.body.data : [];
    report.public_video_models = rows.filter((row) => row?.id === "minimax-h3").map((row) => row.id);
    report.api_key_present = true;
  } else {
    report.api_key_present = false;
  }
  console.log(JSON.stringify(report));
  if (health.status !== 200 || unauthenticated.status === 404) process.exit(1);
}

function assertLiveBudget() {
  const max = Number(process.env.TOKFAI_VIDEO_SMOKE_MAX_POINTS);
  const model = process.env.TOKFAI_VIDEO_SMOKE_MODEL?.trim();
  const variant = process.env.TOKFAI_VIDEO_SMOKE_VARIANT?.trim();
  const key = process.env.TOKFAI_TEST_API_KEY?.trim();
  const pointsPerUnit = Number(process.env.TOKFAI_VIDEO_SMOKE_POINTS_PER_UNIT);
  const saleUnit = process.env.TOKFAI_VIDEO_SMOKE_SALE_UNIT?.trim();
  const cohort = String(process.env.TOKFAI_VIDEO_TEST_USER_IDS ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (cohort.length === 0) {
    console.error("live video smoke requires TOKFAI_VIDEO_TEST_USER_IDS, and the API key must belong to one of those users");
    process.exit(1);
  }
  if (!key || !model || !variant || !Number.isFinite(max) || max <= 0 || !Number.isFinite(pointsPerUnit) || pointsPerUnit <= 0) {
    console.error("live video smoke requires model, variant, points per unit, API key, and a positive MAX_POINTS");
    process.exit(1);
  }
  if (saleUnit !== "per_second" && saleUnit !== "per_request") {
    console.error("TOKFAI_VIDEO_SMOKE_SALE_UNIT must be per_second or per_request");
    process.exit(1);
  }
  return { max, model, variant, key, pointsPerUnit, saleUnit };
}

async function liveVideo() {
  const budget = assertLiveBudget();
  const duration = Number(process.env.TOKFAI_VIDEO_SMOKE_DURATION || 1);
  const estimate = budget.saleUnit === "per_request" ? Math.ceil(budget.pointsPerUnit) : Math.ceil(budget.pointsPerUnit * duration);
  if (estimate > budget.max) {
    console.error(JSON.stringify({ blocked: true, reason: "estimate_above_cap", estimate, max: budget.max }));
    process.exit(1);
  }
  const created = await request("/v1/videos/generations", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${budget.key}`,
      "Content-Type": "application/json",
      "Idempotency-Key": `video-smoke-${Date.now()}`,
    },
    body: JSON.stringify({
      model: budget.model,
      prompt: "a still glass of water on a table",
      duration,
      resolution: budget.variant,
      aspect_ratio: "landscape",
    }),
  });
  const reserved = Number(created.body?.credits_reserved ?? 0);
  if (!(created.status === 200 || created.status === 202) || reserved > budget.max) {
    console.error(JSON.stringify({ blocked: true, reason: "create_rejected_or_above_cap", http: created.status, credits_reserved: reserved }));
    process.exit(1);
  }
  let current = created.body;
  const started = Date.now();
  while (!["succeeded", "failed", "blocked", "timed_out", "refunded", "manual_review"].includes(current?.status) && Date.now() - started < 120_000) {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const polled = await request(`/v1/videos/generations/${encodeURIComponent(current.id)}`, {
      headers: { Authorization: `Bearer ${budget.key}` },
    });
    current = polled.body;
  }
  console.log(JSON.stringify({
    mode: "live",
    status: current?.status ?? null,
    credits_reserved: current?.credits_reserved ?? reserved,
    credits_charged: current?.credits_charged ?? null,
    credits_refunded: current?.credits_refunded ?? null,
    has_result_url: Boolean(current?.result_url),
    request_id: current?.request_id ?? null,
  }));
}

try {
  if (probe) await probeVideo();
  else await liveVideo();
} catch (error) {
  console.error(redact(error instanceof Error ? error.message : "video smoke failed"));
  process.exit(1);
}
