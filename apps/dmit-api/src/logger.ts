import { env } from "./env.js";

type Level = "debug" | "info" | "warn" | "error";

const LEVELS: Record<Level, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const threshold = LEVELS[env.LOG_LEVEL];
const ALLOWED_FIELD_KEYS = new Set([
  "requestId",
  "route",
  "status",
  "code",
  "message",
  "userId",
  "adminUserId",
  "email",
  "authSource",
  "model",
  "stream",
  "bodyKeys",
  "droppedKeys",
  "droppedKeyCount",
  "messagesCount",
  "contentShape",
  "rejectedReason",
  "normalized",
  "noop",
  "zodErrors",
  "validationErrors",
  "upstreamHost",
  "upstreamPath",
  "upstreamStatus",
  "upstreamErrorCode",
  "upstreamCode",
  "upstreamErrorMessage",
  "latencyMs",
  "grsaiBaseHost",
  "grsaiChatPath",
  "grsaiApiKeyMask",
  "requestedModel",
  "resolvedModel",
  "upstreamModel",
  "attemptModel",
  "attemptIndex",
  "apiKeyId",
  "limitKey",
  "keyInflight",
  "globalInflight",
  "reason",
  "limit",
  "current",
  "key_hash",
  "request_id",
  "rate_limit_policy",
  "dbErrorMessage",
  "tokenPrefix",
  "keyId",
  "providerId",
  "providerIndex",
  "dbErrorCode",
  "stage",
  "dbErrorDetails",
  "dbErrorHint",
  "errorName",
  "resourceType",
  "resourceId",
  "action",
  "planId",
  "orderId",
  "stripeCustomerId",
  "stripeErrorCode",
  "stripeErrorType",
  "stripeErrorParam",
  "recreatedCustomer",
  // P961 image cost reconciliation / orphan cost guard
  "tokfai_request_id",
  "provider_task_id",
  "upstream_request_id",
  "provider_status",
  "customer_billing_status",
  "credits_charged",
  "reconcile_result",
  "reconcile_status",
  "orphan_cost_audit",
  "orphan_alarms",
  // P993 image circuit breaker
  "breaker_key",
  "breaker_state_before",
  "breaker_state_after",
  "attempt_model",
  "requested_model",
  "resolved_model",
  "fallback_used",
  "failure_category",
  "task_id",
  "upstream_task_id",
  "upstreamTaskId",
  "needs_reconcile",
  "provider",
  // P970 Cursor / OpenAI tool call compatibility
  "attemptedModel",
  "supportsTools",
  "supportsToolsRequested",
  "hasTools",
  "toolChoice",
  "toolsFallbackApplied",
  "attempts",
  "billing_status",
  "finish_reason",
  "timeoutMs",
  "idleTimeoutMs",
  "totalTimeoutMs",
  "tier",
  "isHeavy",
  "clientStream",
  "viaStreamFallback",
  "fallbackSkippedReason",
  // P971 fake tool-call guard
  "requireToolCall",
  "strictToolCall",
  "upstreamReturnedToolCalls",
  "finishReason",
  "fakeToolCallGuard",
  "autoNoToolCall",
  // P1028 native auto no-tool intent arbitration
  "activeToolMode",
  "arbitrationAttempted",
  "arbitrationResult",
  "toolCallCount",
  "fallbackToOriginalText",
  "freshRemainingTotalMs",
  // P1031 Cursor Agent protocol telemetry (no prompts / args / secrets)
  "toolsCount",
  "toolChoiceKind",
  "parallelToolCalls",
  "messageCount",
  "roleCounts",
  "incomingToolMessageCount",
  "incomingToolCallIdMaxLength",
  "mode",
  "toolNames",
  "toolCallIdLengths",
  "argumentsLengths",
  "contentIsNull",
  "toolMessageCount",
  "toolCallIds",
  "mappedToolCallIds",
  "unmatchedToolCallIdCount",
  // P1033 Cursor tool-result resume
  "resumeToolRound",
  "duplicateToolResultCount",
  "orderViolationCount",
  "knownAssistantToolCallIdCount",
  "nativeResumeAttempts",
  "priorAttempts",
  "emittedToolCallCount",
  "emittedToolIndexes",
  "emittedFinishReason",
  "doneFrameEmitted",
  "clientDisconnected",
  // P1043 native resume fast-path / provider stage timing
  "elapsedMs",
  "native_elapsed_ms",
  "continuation_arbitration_elapsed_ms",
  "first_turn_arbitration_elapsed_ms",
  "repair_elapsed_ms",
  "nativeResumeFastPathApplied",
  // P1048 auto tool-intent repair telemetry (no prompts / secrets)
  "toolIntentDetected",
  "nativeFinishReason",
  // P1049 incomplete multi-step continuation (capability sets only)
  "requiredCapabilities",
  "completedCapabilities",
  "remainingCapabilities",
  // P1055 native tool repair (no prompts / args / secrets)
  "selectedCapability",
  "selectedToolName",
  "toolChoiceStrategy",
  "native_repair_elapsed_ms",
  // P1059 explicit-model transparent gateway
  "transparentGateway",
  // P1061 auto-pro transparent carrier
  "autoProTransparentCarrier",
  "providerAttemptCount",
  "toolCallCount",
  // P1062 early SSE lifecycle + transport / payload diagnostics (numbers only)
  "errorCode",
  "errorCauseCode",
  "causeCode",
  "clientBodyByteLength",
  "upstreamBodyByteLength",
  "messagesByteLength",
  "toolsByteLength",
  "largestToolSchemaBytes",
  // P1067 Azure OpenAI Cursor ingress (no prompts / tools / secrets)
  "azureDeployment",
  "normalizedModel",
  "apiVersionPresent",
  // P1087 / P1088 Codex auto-tool no-call retry (enums / booleans / counts only)
  "originalFinishReason",
  "originalHadToolCalls",
  "retryToolChoice",
  "retryReturnedToolCalls",
  "retryFinishReason",
  "retryToolChoiceBefore",
  "retryToolChoiceAfter",
  "retryProviderFetchStarted",
  "retryProviderReturnedToolCalls",
  "retryResultSelectedForResponse",
  "codexAutoToolRetryAttempted",
  // P1109 transparent Codex/Cursor no tool-force gate
  "retrySkipped",
  "compatFallbackSkipped",
  // P1115 explicit Codex tool_choice policy (enums / counts only)
  "policy",
  "applied",
  "toolChoiceBefore",
  "toolChoiceAfter",
  "clientType",
  "bypassReason",
  // P1116R2 / P1119 upstream tool_choice wire (enums / counts / hashes / bytes)
  "inboundToolChoiceKind",
  "outboundToolChoiceKind",
  "outboundToolChoiceShape",
  "outboundToolChoiceTypeToken",
  "toolTypesSummary",
  "hasFunctionTools",
  "hasUnsupportedToolTypes",
  "bodyShape",
  "unsupportedToolTypeCount",
  "toolNameHashes",
  "parametersByteLengths",
  "largestParametersBytes",
  "totalParametersBytes",
  "missingNameCount",
  "missingParametersCount",
  "inputSchemaPresentCount",
  "emptyParametersStubCount",
  "nonFunctionPassthroughCount",
  // P1090 GRSAI tool-call compatibility fallback (hashes / booleans / counts only)
  "fallbackSelected",
  "fallbackParseSucceeded",
  "allowedToolNameHashes",
  "selectedToolHash",
  "argumentsByteLength",
  // P1093 previous_response_id state bridge (hashes / counts / lengths only)
  "responseIdHash",
  "callIdHash",
  "toolNameHash",
  "ttlMs",
  "outputByteLength",
  "messageCount",
  // P1095 durable responses tool state store
  "storeKind",
  "byteLength",
  // P1097 canonical response.id key alignment
  "publicResponseIdHash",
  "savedResponseIdHash",
  "lookupResponseIdHash",
  "aliasSaved",
  "durableHit",
  // P1098 stream protocol-state save (no prompts / args / secrets)
  "storeFlag",
  "toolCallCount",
  "source",
  // P1100 provider transport attempt / failover (codes / ms / booleans only)
  "transportErrorClass",
  "hasHttpResponse",
  "retryable",
  "billable",
  "selectedForResponse",
  "retryReason",
  "sameProviderTransportRetry",
  "transportAttemptIndex",
  "streamFirstTokenTimeoutMs",
  "allowFallback",
  "fromModel",
  "toModel",
  // P8 provider health / circuit / fallback pool
  "success_count",
  "timeout_count",
  "error_count",
  "circuit_open_until",
  "failureKind",
  "timeoutInWindow",
  "gatewayInWindow",
  "windowMs",
  "cooldownMs",
  "fromProviderId",
  "toProviderId",
  "skippedProviderIds",
  "configuredProviders",
  "last_error_code",
  "reason",
  // P10 model timeout policy + auto-fast empty pool
  "firstTokenTimeoutMs",
  "attemptTimeoutMs",
  "modelPolicyId",
  "remainingProviderIds",
  // P9 GRSAI chat body sanitizer (counts / key names only — never messages)
  "droppedKeys",
  "convertedRoles",
  "contentShapeBefore",
  "contentShapeAfter",
  "messageCount",
  "multimodalDowngraded",
  "droppedKeyCount",
  // Audio P3 — Hermes OpenAI audio compatibility markers (no secrets / no audio bytes)
  "hermes_audio_compat",
  "hits_tokfai_audio",
  "openai_direct_not_observed_on_tokfai",
  "outcome",
  "likely_hermes",
  "user_agent",
  "stt_source",
  "error_code",
  "api_key_id",
  "user_id",
  "channel_id",
  "upstream_model",
  "bytes",
  "raw_body_bytes",
  "content_length_checked",
  "max_upload_bytes",
  "mime_type",
  "filename_ext",
  "transcript_chars",
  "tts_source",
  "voice",
  "input_chars",
  "latency_ms",
  "err_name",
  // STT ffmpeg normalize (webm/opus → 16 kHz mono wav)
  "original_mime",
  "original_bytes",
  "normalized_bytes",
  "duration",
]);

const SENSITIVE_LOG_KEY_LITERAL =
  /database_url|postgres|service_role|api_key|authorization|\bbearer\b|cookie|password|\bsecret\b|\btoken\b|supabase|stripe|webhook/i;

function scrubBodyKeysLogValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  if (!SENSITIVE_LOG_KEY_LITERAL.test(value)) return value;
  // Never leave forbidden key-name literals in log lines (HGK dirty greps).
  const parts = value.split(",").map((p) => p.trim()).filter(Boolean);
  const safe: string[] = [];
  let redacted = 0;
  for (const part of parts) {
    const m = /^redacted_keys:(\d+)$/i.exec(part);
    if (m) {
      redacted += Number(m[1]) || 0;
      continue;
    }
    if (SENSITIVE_LOG_KEY_LITERAL.test(part)) {
      redacted += 1;
      continue;
    }
    safe.push(part);
  }
  if (redacted > 0) safe.push(`redacted_keys:${redacted}`);
  return safe.join(",");
}

/**
 * Minimal structured logger. Emits one JSON line per call so containers /
 * log aggregators can parse it. Keep secrets out — never log API keys,
 * JWTs, Stripe payloads in full, or anything with raw user content.
 */
function sanitizeFields(fields?: Record<string, unknown>): Record<string, unknown> {
  if (!fields) return {};

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!ALLOWED_FIELD_KEYS.has(key)) continue;
    if (key === "bodyKeys" || key === "droppedKeys") {
      out[key] = scrubBodyKeysLogValue(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function emit(level: Level, message: string, fields?: Record<string, unknown>) {
  if (LEVELS[level] < threshold) return;
  const line = {
    ts: new Date().toISOString(),
    level,
    msg: message,
    ...sanitizeFields(fields),
  };
  // Stdout for info, stderr for warn+.
  const out = level === "error" || level === "warn" ? process.stderr : process.stdout;
  out.write(`${JSON.stringify(line)}\n`);
}

export const log = {
  debug: (msg: string, fields?: Record<string, unknown>) =>
    emit("debug", msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) =>
    emit("info", msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) =>
    emit("warn", msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) =>
    emit("error", msg, fields),
};
