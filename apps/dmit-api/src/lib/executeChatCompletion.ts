import { z } from "zod";

import { isImageModel } from "../capabilities/modelCapabilityPolicy.js";
import { IMAGE_MODEL_NOT_FOR_CHAT_CODE } from "./imageProviderIsolation.js";
import { isSlowExperimentalChatModel } from "../catalog/modelRegistry.js";
import {
  ALL_TOOL_UPSTREAMS_UNAVAILABLE_CODE,
  MODEL_NOT_TOOL_CAPABLE_CODE,
  MODEL_NOT_TOOL_CAPABLE_MESSAGE,
  TOOL_CALL_NOT_GENERATED_CODE,
  TOOL_ROUND_RESUME_UNAVAILABLE_CODE,
  TOOL_ROUND_RESUME_UNAVAILABLE_MESSAGE,
  TOOLS_CAPABLE_FALLBACK_MODELS,
  clientRequiresToolCall,
  effectiveToolChoice,
  extractResponseFinishReason,
  isStrictToolCallRequest,
  isVerifiedToolCapableModel,
  modelSupportsTools,
  normalizeToolCallsOnChatCompletion,
  requestHasTools,
  requestHasNonEmptyTools,
  resolveNativeToolResumeAttempts,
  resolveToolResumeAttempts,
  resolveToolsCapableAttempts,
  resolveToolCallingMode,
  canNativeEmulatedRepair,
  responseHasToolCalls,
  shouldAttemptAutoToolIntentArbitration,
  shouldAttemptResumeToolContinuationArbitration,
  stripToolsFromChatBody,
  toolChoiceSummary,
  type ToolCallingMode,
} from "./toolCallCapability.js";
import {
  applyGeminiAdapterToolResumeToUpstreamChatBody,
  isRegisteredGeminiAdapterToolResumeModel,
} from "./compat/providers/geminiAdapter.js";
import {
  compileEmulatedResumeTranscript,
  compileEmulatedUpstreamBody,
  detectExplicitToolExecutionIntent,
  shouldContinueIncompleteToolTask,
} from "./toolIntentCompiler.js";
import {
  applyToolIntentToChatCompletion,
  extractAssistantContentFromCompletion,
  parseToolIntentFromContent,
} from "./toolIntentParser.js";
import {
  TOOL_EMULATION_UNAVAILABLE_CODE,
  TOOL_NAME_NOT_ALLOWED_CODE,
  isToolIntentRepairableCode,
  toolIntentApiError,
} from "./toolIntentErrors.js";
import {
  adaptGrsaiNativeForcedToolChoiceBody,
  assertNativeForcedToolCallsMatch,
  forcedToolChoiceClientError,
  resolveForcedToolChoice,
  shouldAdaptGrsaiNativeObjectToolChoice,
} from "./grsaiNativeToolChoiceAdapter.js";
import {
  applyNativeToolRepairToUpstreamBody,
  selectNativeRepairTool,
  shouldAttemptNativeToolRepair,
  type NativeRepairToolSelection,
} from "./nativeToolRepair.js";
import {
  applyCodexAutoToolRetryRequiredChoice,
  codexAutoRetryHasMeaningfulAssistantText,
  shouldAttemptCodexAutoToolNoCallRetry,
  shouldRejectCodexAutoToolRetryBlankSuccess,
  summarizeCodexRetryToolChoice,
} from "./codexAutoToolRetry.js";
import {
  applyGrsaiToolCompatFallbackToCompletion,
  buildGrsaiToolCompatFallbackUpstreamBody,
  hashToolNameForLog,
  parseGrsaiToolCompatFallbackCompletion,
  shouldAttemptGrsaiToolCompatFallback,
} from "./grsaiToolCompatFallback.js";
import { isTransparentExplicitModelRequest } from "./transparentExplicitModelGateway.js";
import {
  shouldBypassTokfaiToolForceForTransparentClient,
  TRANSPARENT_TOOL_FORCE_BYPASS_REASON,
} from "./transparentToolForceBypass.js";
import {
  applyCodexExplicitToolChoicePolicy,
  resolveCodexExplicitToolChoicePolicy,
} from "./codexExplicitToolChoicePolicy.js";
import { summarizeOutboundToolChoiceWire } from "./upstreamToolChoiceWireDiag.js";
import { isAutoProTransparentCarrier } from "./autoProTransparentCarrier.js";
import { normalizeOpenAiFinishReasonOnChatCompletion } from "./openaiFinishReason.js";
import { chatBodyKeysForLog } from "./chatCompletionDiagnostics.js";

function toolsCapableSuggestions(): string[] {
  return [
    "auto-pro",
    "gpt-5-pro",
    ...TOOLS_CAPABLE_FALLBACK_MODELS,
  ];
}

import { ApiError } from "../errors.js";
import { env } from "../env.js";
import { log } from "../logger.js";
import type { ChatCaller } from "../middleware/chatAuth.js";
import { supabase } from "../supabase.js";
import type { UsageLogInsert } from "../types.js";
import {
  isBlockedVideoModel,
  isModelAllowedForChat,
  listAvailableChatModelIds,
  priceCreditsFor,
} from "../catalog/modelCatalog.js";
import { CHAT_FAILURE_CHARGE_POINTS, splitPromptAndCachedTokens, VIDEO_BILLING_NOT_AVAILABLE_CODE } from "./computePoints.js";
import { isModelEnabledForTenant } from "../tenants/resolve.js";
import { providerFetch, isChatFallbackEligible } from "../upstream/grsai.js";
import {
  isSameProviderUpstreamRetryEligible,
  isTransportRetryEligible,
  STABLE_UPSTREAM_TIMEOUT_PUBLIC_MESSAGE,
  TRANSPORT_RETRIES_EXHAUSTED_PUBLIC_MESSAGE,
  transportRetryReason,
} from "./providerTransportAttempt.js";
import {
  formatModelNotRegisteredMessage,
  MODEL_NOT_AVAILABLE_CODE,
  resolveChatModel,
} from "../upstream/modelAliases.js";
import {
  isChatSecondaryProviderConfigured,
  resolveProviderAttempts,
} from "../upstream/providers.js";
import {
  filterAttemptsByCircuitBreaker,
  recordModelFailure,
  recordModelSuccess,
} from "../upstream/modelCircuitBreaker.js";
import {
  filterProvidersByTimeoutCircuit,
  recordProviderModelSuccess,
  recordProviderModelTimeout,
} from "../upstream/providerModelCircuitBreaker.js";
import {
  filterProvidersByHealth,
  isAutoRoutingAlias,
  isProviderCircuitOpen,
  isProviderHealthFailureEligible,
  NO_FALLBACK_PROVIDER_TIMEOUT_PUBLIC_MESSAGE,
  PROVIDER_TEMPORARILY_UNHEALTHY_HINT,
  recordProviderHealthFailure,
  recordProviderHealthSuccess,
} from "../upstream/providerHealth.js";
import { providerFetchChatPreferNativeNonStream } from "../upstream/providerFetchChatStreamAssembled.js";
import { buildUpstreamChatBody, droppedUpstreamChatKeysForAudit } from "./upstreamChatBody.js";
import {
  isGrsaiChatProvider,
  isUpstreamInvalidRequest,
  logChatBodySanitized,
  sanitizeChatBodyForProvider,
} from "./sanitizeChatBodyForProvider.js";
import { getProviderCapabilityProfile } from "./compat/providerCapabilities.js";
import { measureChatCompletionBodyBytes } from "./chatBodyByteDiagnostics.js";
import {
  CHAT_USAGE_ESTIMATION_ALGORITHM,
  coalesceUpstreamUsageTotal,
  estimateChatUsageFromPayload,
  shouldEstimateChatUsage,
  type NormalizedChatUsage,
} from "./chatUsageFallback.js";
import {
  cloneNormalizedUsage,
  hasBillableUsageStage,
  mergeNormalizedUsages,
  type BillableUsageComponent,
  type BillableUsageStage,
} from "./billableUsageAggregation.js";
import {
  applyNativeResumeFastPathInstruction,
  countTools,
  ensureClientSafeToolCallIdsOnCompletion,
  extractCompletedToolSignatures,
  extractHistoricalToolCallIds,
  extractResponseToolCallMeta,
  filterNovelToolCallsOnCompletion,
  shouldApplyNativeResumeFastPath,
  summarizeRoleCounts,
  toolChoiceKind,
  validateCursorToolTranscript,
} from "./cursorToolProtocol.js";
import {
  isGemini25FlashNonStreamStreamFallbackPath,
  isGemini25FlashStreamFallbackEligible,
} from "./gemini25FlashNonStreamStreamFallback.js";
import {
  releaseGlobalUpstream,
  tryAcquireGlobalUpstream,
} from "../gateway/concurrency.js";
import {
  acquireHeavyResponsesPermit,
  type HeavyQueueAcquireResult,
} from "../gateway/heavyResponsesQueue.js";
import {
  assertCreditPeriodLimits,
  assertTokenBudget,
  isUnlimitedBillingUser,
  logUnlimitedBillingGranted,
  resolveMaxOutputTokens,
} from "../gateway/keySafetyLimits.js";
import {
  assertTrialQuotaGuards,
  logCommercialRequestTrace,
  TRIAL_QUOTA_ERROR_CODES,
} from "../gateway/trialQuotaGuard.js";
import { logGatewayOverloaded } from "../routes/chatGatewayLogs.js";
import {
  lookupBillingIdempotency,
  recordSuccessfulUsageAndDebit as persistSuccessfulUsageAndDebit,
} from "./usageBilling.js";
import { resolveUpstreamTimeoutPolicy } from "./upstreamTimeoutPolicy.js";
import {
  buildFailureRoutingEvidence,
  buildSuccessRoutingEvidence,
  mergeTokfaiRouting,
  routingEvidenceSnapshot,
  routingEvidenceToLogFields,
  type TokfaiRoutingEvidence,
} from "./routingEvidence.js";
import {
  resolveUsageRouteAudit,
  usageRouteAuditLogFields,
  usageRouteAuditSnapshotFields,
} from "./usageRouteAudit.js";

/**
 * Client fields that must NEVER influence billing or tenant resolution.
 * Server derives tenant/user/plan/balance from the verified API key / JWT only.
 */
const FORBIDDEN_CLIENT_BILLING_KEYS = [
  "tenant_id",
  "price",
  "credits",
  "cost",
  "credits_charged",
  "resolved_model",
  "bypass_billing",
  "unlimited",
  "free",
] as const;

/**
 * Cherry / AI SDK often send null or stringified numbers for unset optionals.
 * Coerce when possible; strip unrecognized values instead of 400ing the client.
 */
function coerceOptionalFiniteNumberInput(v: unknown): unknown {
  if (v === null || v === undefined || v === "") return undefined;
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function coerceOptionalPositiveIntInput(v: unknown): unknown {
  if (v === null || v === undefined || v === "") return undefined;
  let n: number | undefined;
  if (typeof v === "number" && Number.isFinite(v)) n = v;
  else if (typeof v === "string" && v.trim() !== "") {
    const parsed = Number(v);
    if (Number.isFinite(parsed)) n = parsed;
  }
  if (n === undefined) return undefined;
  const i = Math.trunc(n);
  // Non-positive → strip (Cherry may send 0); do not hard-400.
  return i > 0 ? i : undefined;
}

const optionalFiniteNumber = z.preprocess(
  coerceOptionalFiniteNumberInput,
  z.number().finite().optional()
);

const optionalPositiveInt = z.preprocess(
  coerceOptionalPositiveIntInput,
  z.number().int().positive().optional()
);

const optionalBoolean = z.preprocess((v) => {
  if (v === null || v === "") return undefined;
  if (v === "true" || v === 1) return true;
  if (v === "false" || v === 0) return false;
  if (typeof v === "boolean") return v;
  // Unrecognized stream values → omit (default non-stream) rather than 400.
  return undefined;
}, z.boolean().optional());

export const ChatMessageSchema = z
  .object({
    role: z.string().min(1),
    /** string | content-parts array | null — normalized before upstream. */
    content: z.unknown().optional(),
  })
  .passthrough();

export const ChatCompletionRequestSchema = z
  .object({
    model: z.preprocess(
      (v) => (v === null || v === "" ? undefined : v),
      z.string().min(1).optional()
    ),
    messages: z.array(ChatMessageSchema).min(1),
    temperature: optionalFiniteNumber,
    top_p: optionalFiniteNumber,
    max_tokens: optionalPositiveInt,
    max_completion_tokens: optionalPositiveInt,
    presence_penalty: optionalFiniteNumber,
    frequency_penalty: optionalFiniteNumber,
    stop: z.unknown().optional(),
    tools: z.unknown().optional(),
    tool_choice: z.unknown().optional(),
    parallel_tool_calls: optionalBoolean,
    response_format: z.unknown().optional(),
    metadata: z.unknown().optional(),
    user: z.preprocess(
      (v) => (v === null || v === "" ? undefined : v),
      z.string().optional()
    ),
    /** OpenAI SDK / Cherry compat — accepted, not forwarded upstream. */
    stream_options: z.unknown().optional(),
    stream: optionalBoolean,
  })
  .passthrough();

export type ChatCompletionRequestBody = z.infer<
  typeof ChatCompletionRequestSchema
>;

interface ChatCompletionUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
}

interface ChatCompletionChoice {
  finish_reason?: string | null;
}

interface ChatCompletionResponse {
  id?: string;
  object?: string;
  created?: number;
  model?: string;
  choices?: ChatCompletionChoice[];
  usage?: ChatCompletionUsage;
}

const UPSTREAM_ERROR_CODES = new Set([
  "upstream_auth_error",
  "upstream_rate_limited",
  "upstream_model_busy",
  "upstream_model_unavailable",
  "model_not_available",
  "model_not_supported",
  "upstream_timeout",
  "upstream_error",
  "all_upstreams_unavailable",
  "gateway_overloaded",
]);

export interface ExecuteChatCompletionInput {
  caller: ChatCaller;
  requestId: string;
  body: ChatCompletionRequestBody;
  route?: string;
  limitKey?: string;
  idempotencyKey?: string | null;
  /** Client asked for SSE; upstream remains non-stream, but idle timeout applies. */
  clientStream?: boolean;
  /**
   * Called after model/credit/budget prechecks succeed and immediately before
   * upstream provider attempts. Used by stream=true to flush the first SSE
   * frame without waiting on the model. Not invoked on precheck failures or
   * idempotent replay.
   * P1080 — for /v1/responses stream=true, invoked BEFORE Heavy queue wait so
   * the client keeps an SSE connection (response.created + ping) while queued.
   */
  onAfterPrecheck?: () => void | Promise<void>;
  /** Client disconnect — aborts Heavy queue wait and in-flight provider fetch (P1080). */
  abortSignal?: AbortSignal;
}

export type ExecuteChatCompletionResult =
  | {
      ok: true;
      response: Record<string, unknown>;
      creditsCharged: number;
      resolvedModel: string;
      requestedModel: string;
      requestId: string;
    }
  | {
      ok: false;
      errorCode: string;
      errorMessage: string;
      requestId: string;
      httpStatus: number;
      /** Optional Retry-After seconds for Heavy queue capacity errors (P1001). */
      retryAfterSeconds?: number;
      suggestedModels?: string[];
      /** P984 — client-safe routing / billing evidence for error tokfai. */
      routing?: TokfaiRoutingEvidence;
    };

export async function executeChatCompletion(
  input: ExecuteChatCompletionInput
): Promise<ExecuteChatCompletionResult> {
  const startedAt = Date.now();
  const { caller, requestId } = input;
  const route = input.route ?? "/v1/chat/completions";
  const limitKey = input.limitKey ?? caller.apiKeyId ?? `user:${caller.userId}`;
  const clientStream = input.clientStream === true;

  // Never trust client billing / tenant overrides — strip before any use.
  const body = stripClientBillingOverrides(input.body);

  const requestedRaw = (body.model || env.BOT_MODEL).trim();
  const allowFallbackRaw = (body as Record<string, unknown>).allow_fallback;
  const allowFallback =
    allowFallbackRaw === true ||
    allowFallbackRaw === 1 ||
    allowFallbackRaw === "true" ||
    allowFallbackRaw === "1";
  const resolvedRequest = resolveChatModel(requestedRaw, new Set(), {
    allowFallback,
  });
  /** Internal catalog / alias id after consumer compatibility rewrite. */
  const requestedModel = resolvedRequest.canonicalId;

  const makeFailRouting = (opts?: {
    errorCode?: string | null;
    attemptedModels?: string[];
    resolvedModel?: string | null;
    fallbackAttempts?: number;
    fallbackReason?: string | null;
  }): TokfaiRoutingEvidence =>
    buildFailureRoutingEvidence({
      requestId,
      requestedRaw,
      canonicalId: requestedModel,
      isAlias: resolvedRequest.isAlias,
      resolvedModel: opts?.resolvedModel ?? null,
      attemptedModels:
        opts?.attemptedModels ??
        (resolvedRequest.attempts.length > 0
          ? resolvedRequest.attempts
          : [requestedModel]),
      fallbackAttempts: opts?.fallbackAttempts,
      latencyMs: Date.now() - startedAt,
      fallbackReason: opts?.fallbackReason ?? opts?.errorCode ?? null,
      errorCode: opts?.errorCode ?? null,
    });

  let timeoutPolicy = resolveUpstreamTimeoutPolicy({
    route,
    requestedModel: requestedRaw,
    resolvedModel: requestedModel,
    body,
    clientStream,
  });

  log.info("upstream_timeout_policy", {
    ...routingEvidenceToLogFields(
      makeFailRouting({ attemptedModels: resolvedRequest.attempts }),
      {
        route,
        status: null,
        providerId: null,
        providerLabel: null,
        upstreamStatus: null,
        upstreamErrorCode: null,
      }
    ),
    tier: timeoutPolicy.tier,
    isHeavy: timeoutPolicy.isHeavy,
    timeoutMs: timeoutPolicy.upstreamTimeoutMs,
    idleTimeoutMs: timeoutPolicy.idleTimeoutMs,
    totalTimeoutMs: timeoutPolicy.totalTimeoutMs,
    streamFirstTokenTimeoutMs: timeoutPolicy.streamFirstTokenTimeoutMs,
    reason: timeoutPolicy.reason,
    clientStream,
    allowFallback,
    // Policy log is pre-attempt; not a billing event.
    billing_status: "not_billable",
    credits_charged: 0,
  });

  // P10 — stable model timeout selection (ops / acceptance).
  log.info("timeout_policy_selected", {
    request_id: requestId,
    requestId,
    route,
    model: requestedRaw,
    resolvedModel: requestedModel,
    firstTokenTimeoutMs: timeoutPolicy.firstTokenTimeoutMs,
    attemptTimeoutMs: timeoutPolicy.attemptTimeoutMs,
    totalTimeoutMs: timeoutPolicy.totalTimeoutMs,
    reason: timeoutPolicy.modelPolicyId,
    billing_status: "not_billable",
  });

  if (
    requestedRaw !== requestedModel ||
    resolvedRequest.normalized !== requestedModel
  ) {
    log.info("model_resolved", {
      route,
      requestId,
      requestedModel: requestedRaw,
      normalizedModel: resolvedRequest.normalized,
      resolvedModel: requestedModel,
      isAlias: resolvedRequest.isAlias,
      attempts: resolvedRequest.attempts,
    });
  }

  // Image/media models must use POST /v1/images/generations — never chat/responses.
  // No fallback into text providers; not_billable (failed usage log only, no debit).
  if (isImageModel(requestedRaw) || isImageModel(requestedModel)) {
    const suggestedModels = await listAvailableChatModelIds();
    const errorCode = IMAGE_MODEL_NOT_FOR_CHAT_CODE;
    const errorMessage =
      "Image models cannot be used on /v1/chat/completions. Use POST /v1/images/generations.";

    log.warn("image_model_not_for_chat", {
      code: IMAGE_MODEL_NOT_FOR_CHAT_CODE,
      route,
      requestId,
      requestedModel: requestedRaw,
      normalizedModel: resolvedRequest.normalized,
      resolvedModel: requestedModel,
      reason: "image_capability_isolation",
      billing_status: "not_billable",
      supportedModels: suggestedModels,
    });

    const routing = makeFailRouting({
      errorCode,
      fallbackReason: "image_capability_isolation",
    });

    await writeUsageLog(
      failedUsageLog({
        user_id: caller.userId,
        api_key_id: caller.apiKeyId,
        tenant_id: caller.tenantId,
        model: requestedRaw,
        status: "failed",
        request_id: requestId,
        error_code: errorCode,
        error_message: errorMessage,
        latency_ms: Date.now() - startedAt,
        billing_status: "not_billable",
        billable: false,
        credits_charged: 0,
      }),
      route,
      routingEvidenceSnapshot(routing)
    );

    return {
      ok: false,
      errorCode,
      errorMessage,
      requestId,
      httpStatus: 400,
      suggestedModels,
      routing,
    };
  }

  if (await isBlockedVideoModel(requestedRaw)) {
    const suggestedModels = await listAvailableChatModelIds();
    const errorCode = VIDEO_BILLING_NOT_AVAILABLE_CODE;
    const errorMessage = "视频计费尚未开放。";

    log.warn("video_billing_not_available", {
      code: errorCode,
      route,
      requestId,
      requestedModel: requestedRaw,
      billing_status: "not_billable",
      credits_charged: CHAT_FAILURE_CHARGE_POINTS,
    });

    const routing = makeFailRouting({ errorCode });

    await writeUsageLog(
      failedUsageLog({
        user_id: caller.userId,
        api_key_id: caller.apiKeyId,
        tenant_id: caller.tenantId,
        model: requestedRaw,
        status: "failed",
        request_id: requestId,
        error_code: errorCode,
        error_message: errorMessage,
        latency_ms: Date.now() - startedAt,
        billing_status: "not_billable",
        billable: false,
        credits_charged: CHAT_FAILURE_CHARGE_POINTS,
      }),
      route,
      routingEvidenceSnapshot(routing)
    );

    return {
      ok: false,
      errorCode,
      errorMessage,
      requestId,
      httpStatus: 400,
      suggestedModels,
      routing,
    };
  }

  if (!(await isModelAllowedForChat(requestedRaw))) {
    const suggestedModels = await listAvailableChatModelIds();
    const errorCode = MODEL_NOT_AVAILABLE_CODE;
    const errorMessage = formatModelNotRegisteredMessage(requestedRaw);

    log.warn("model_not_available", {
      code: MODEL_NOT_AVAILABLE_CODE,
      route,
      requestId,
      requestedModel: requestedRaw,
      normalizedModel: resolvedRequest.normalized,
      resolvedModel: requestedModel,
      supportedModels: suggestedModels,
      billing_status: "not_billable",
      credits_charged: 0,
    });

    const routing = makeFailRouting({ errorCode });

    await writeUsageLog(
      failedUsageLog({
        user_id: caller.userId,
        api_key_id: caller.apiKeyId,
        tenant_id: caller.tenantId,
        model: requestedRaw,
        status: "failed",
        request_id: requestId,
        error_code: errorCode,
        error_message: errorMessage,
        latency_ms: Date.now() - startedAt,
        billing_status: "not_billable",
        billable: false,
        credits_charged: 0,
      }),
      route,
      routingEvidenceSnapshot(routing)
    );

    return {
      ok: false,
      errorCode,
      errorMessage,
      requestId,
      httpStatus: 400,
      suggestedModels,
      routing,
    };
  }

  if (!(await isModelEnabledForTenant(caller.tenantId, requestedModel))) {
    const errorCode = "model_disabled_for_tenant";
    const errorMessage = `Model is not available on this site: ${requestedRaw}`;
    const routing = makeFailRouting({ errorCode });

    await writeUsageLog(
      failedUsageLog({
        user_id: caller.userId,
        api_key_id: caller.apiKeyId,
        tenant_id: caller.tenantId,
        model: requestedRaw,
        status: "failed",
        request_id: requestId,
        error_code: errorCode,
        error_message: errorMessage,
        latency_ms: Date.now() - startedAt,
        billing_status: "not_billable",
        billable: false,
        credits_charged: 0,
      }),
      route,
      routingEvidenceSnapshot(routing)
    );

    return {
      ok: false,
      errorCode,
      errorMessage,
      requestId,
      httpStatus: 403,
      routing,
    };
  }

  const isAlias = resolvedRequest.isAlias;
  const rawAttempts = resolvedRequest.attempts;
  let attempts = isAlias
    ? await filterAttemptsByCircuitBreaker(rawAttempts)
    : rawAttempts;

  if (isAlias) {
    const listed: string[] = [];
    for (const attemptModel of attempts) {
      if (await isModelAllowedForChat(attemptModel)) {
        listed.push(attemptModel);
      }
    }
    attempts = listed;
  }

  if (isAlias && attempts.length === 0) {
    const err = allUpstreamsUnavailableError();
    const routing = await logChatFailure({
      caller,
      requestId,
      requestedModel,
      requestedRaw,
      isAlias,
      attemptedModels: [],
      startedAt,
      err,
      route,
    });
    return failureResult(err, requestId, requestedModel, routing);
  }

  // P974/P1019/P1027 — tools routing.
  // Alias (auto-pro / gpt-5-pro / …): capability is decided by concrete
  // attempts via resolveToolsCapableAttempts — never by alias id alone.
  // Direct models keep an explicit verifiedRequested gate.
  // P1027: non-empty tools ⇒ supportsToolsRequested=true; missing/null
  // tool_choice ≡ auto (not "tools not requested"); do not strip tools
  // solely because tool_choice is absent.
  const hasTools = requestHasTools(body);
  const supportsToolsRequested = requestHasNonEmptyTools(body);
  const strictToolCallRequest = isStrictToolCallRequest(body);
  const verifiedRequested =
    isVerifiedToolCapableModel(requestedRaw) ||
    isVerifiedToolCapableModel(requestedModel);
  let toolsFallbackApplied = false;
  let toolsDegradedToChat = false;
  let upstreamBodySource: ChatCompletionRequestBody = body;

  if (hasTools) {
    const attemptChain =
      attempts.length > 0 ? attempts : [requestedModel];

    // Alias → resolve concrete tool-capable attempts (no global fallback inject).
    // Direct → keep verifiedRequested as the primary gate; when verified,
    // still reorder/filter via resolveToolsCapableAttempts.
    const toolsResolved = isAlias
      ? resolveToolsCapableAttempts({
          requestedModel: requestedRaw,
          attempts: attemptChain,
          allowGlobalFallback: false,
        })
      : verifiedRequested
        ? resolveToolsCapableAttempts({
            requestedModel: requestedRaw,
            attempts: attemptChain,
          })
        : null;

    const concreteToolAttemptsAvailable =
      toolsResolved != null && toolsResolved.attempts.length > 0;

    if (strictToolCallRequest && !concreteToolAttemptsAvailable) {
      const errorCode = MODEL_NOT_TOOL_CAPABLE_CODE;
      const errorMessage = MODEL_NOT_TOOL_CAPABLE_MESSAGE;
      const suggestedModels = toolsCapableSuggestions().filter((id) =>
        isVerifiedToolCapableModel(id)
      );
      log.warn("model_not_tool_capable", {
        code: errorCode,
        ...routingEvidenceToLogFields(
          makeFailRouting({
            errorCode,
            attemptedModels: attemptChain,
            fallbackReason: "model_not_tool_capable",
          }),
          {
            route,
            status: 400,
            attemptedModel: attemptChain[0] ?? requestedModel,
            providerId: null,
            providerLabel: null,
            upstreamStatus: null,
            upstreamErrorCode: null,
          }
        ),
        supportsTools: false,
        hasTools: true,
        supportsToolsRequested,
        toolChoice: toolChoiceSummary(body),
        requireToolCall: clientRequiresToolCall(body),
        strictToolCall: true,
        isAlias,
        verifiedRequested,
        bodyKeys: chatBodyKeysForLog(body),
      });
      const routing = makeFailRouting({
        errorCode,
        attemptedModels: attemptChain,
        fallbackReason: "model_not_tool_capable",
      });
      await writeUsageLog(
        failedUsageLog({
          user_id: caller.userId,
          api_key_id: caller.apiKeyId,
          tenant_id: caller.tenantId,
          model: requestedRaw,
          status: "failed",
          request_id: requestId,
          error_code: errorCode,
          error_message: errorMessage,
          latency_ms: Date.now() - startedAt,
          billing_status: "not_billable",
          billable: false,
          credits_charged: 0,
        }),
        route,
        routingEvidenceSnapshot(routing)
      );
      return {
        ok: false,
        errorCode,
        errorMessage,
        requestId,
        httpStatus: 400,
        ...(suggestedModels.length ? { suggestedModels } : {}),
        routing,
      };
    }

    if (!strictToolCallRequest && !concreteToolAttemptsAvailable) {
      // tool_choice:auto (incl. missing/null) with no concrete capable
      // attempt → ordinary chat. Unsupported/image keep this degrade path.
      toolsDegradedToChat = true;
      upstreamBodySource = stripToolsFromChatBody(
        body as Record<string, unknown>
      ) as ChatCompletionRequestBody;
      log.info("chat_tools_degraded_to_chat", {
        requestId,
        route,
        requestedModel: requestedRaw,
        resolvedModel: requestedModel,
        hasTools: true,
        supportsToolsRequested,
        toolChoice: toolChoiceSummary(body),
        autoNoToolCall: true,
        supportsTools: false,
        isAlias,
        verifiedRequested,
      });
    } else if (concreteToolAttemptsAvailable && toolsResolved) {
      toolsFallbackApplied = toolsResolved.fallbackApplied;
      attempts = toolsResolved.attempts;
      log.info("chat_tools_capability", {
        requestId,
        route,
        requestedModel: requestedRaw,
        resolvedModel: requestedModel,
        attemptedModel: attempts[0] ?? null,
        supportsTools: toolsResolved.supportsTools,
        supportsToolsRequested,
        hasTools: true,
        toolChoice: toolChoiceSummary(body),
        bodyKeys: chatBodyKeysForLog(body),
        toolsFallbackApplied,
        isAlias,
        attempts,
      });
    }
  } else {
    log.info("chat_request_capability", {
      requestId,
      route,
      requestedModel: requestedRaw,
      resolvedModel: requestedModel,
      supportsTools: verifiedRequested,
      supportsToolsRequested: false,
      hasTools: false,
      toolChoice: toolChoiceSummary(body),
      bodyKeys: chatBodyKeysForLog(body),
    });
  }

  // P1031/P1033/P1046 — Cursor protocol telemetry + role=tool transcript
  // validation. Historical toolMessageCount ≠ resumeToolRound; only a trailing
  // contiguous role=tool block mapped to the nearest assistant.tool_calls
  // sets resumeToolRound (waiting for assistant continuation).
  const toolTranscript = validateCursorToolTranscript(
    (body as { messages?: unknown }).messages
  );
  const roundTrip = toolTranscript.analysis;
  const resumeToolRound =
    toolTranscript.ok && toolTranscript.resumeToolRound === true;
  const trailingToolMessageCount = toolTranscript.trailingToolMessageCount;

  if (supportsToolsRequested || roundTrip.toolMessageCount > 0) {
    const parallelRaw = (body as { parallel_tool_calls?: unknown })
      .parallel_tool_calls;
    log.info("cursor_tool_request_received", {
      requestId,
      route,
      requestedModel: requestedRaw,
      resolvedModel: requestedModel,
      stream: clientStream,
      toolsCount: countTools((body as { tools?: unknown }).tools),
      toolChoiceKind: toolChoiceKind(
        (body as { tool_choice?: unknown }).tool_choice
      ),
      parallelToolCalls:
        typeof parallelRaw === "boolean" ? parallelRaw : null,
      messageCount: roundTrip.messageCount,
      roleCounts: summarizeRoleCounts(
        (body as { messages?: unknown }).messages
      ),
      incomingToolMessageCount: roundTrip.toolMessageCount,
      trailingToolMessageCount,
      incomingToolCallIdMaxLength: roundTrip.incomingToolCallIdMaxLength,
      hasTools,
      supportsToolsRequested,
      resumeToolRound,
    });
  }
  if (roundTrip.toolMessageCount > 0) {
    log.info("cursor_tool_round2_received", {
      requestId,
      route,
      toolMessageCount: roundTrip.toolMessageCount,
      trailingToolMessageCount,
      toolCallIds: roundTrip.toolCallIds.slice(0, 32),
      mappedToolCallIds: roundTrip.mappedToolCallIds.slice(0, 32),
      unmatchedToolCallIdCount: roundTrip.unmatchedToolCallIdCount,
      messageCount: roundTrip.messageCount,
      resumeToolRound,
      duplicateToolResultCount: toolTranscript.duplicateToolResultCount,
      orderViolationCount: toolTranscript.orderViolationCount,
    });
  }

  // P1033 — reject illegal tool transcripts before any provider fetch.
  if (!toolTranscript.ok) {
    const err = ApiError.badRequest(toolTranscript.message, toolTranscript.code);
    const routing = makeFailRouting({
      errorCode: toolTranscript.code,
      attemptedModels: attempts,
      fallbackReason: toolTranscript.code,
    });
    log.warn("cursor_tool_transcript_rejected", {
      requestId,
      route,
      code: toolTranscript.code,
      unmatchedToolCallIdCount: roundTrip.unmatchedToolCallIdCount,
      toolMessageCount: roundTrip.toolMessageCount,
      duplicateToolResultCount: toolTranscript.duplicateToolResultCount,
      orderViolationCount: toolTranscript.orderViolationCount,
      knownAssistantToolCallIdCount: roundTrip.knownAssistantToolCallIdCount,
      billing_status: "not_billable",
      credits_charged: 0,
    });
    await writeUsageLog(
      failedUsageLog({
        user_id: caller.userId,
        api_key_id: caller.apiKeyId,
        tenant_id: caller.tenantId,
        model: requestedRaw,
        status: "failed",
        request_id: requestId,
        error_code: toolTranscript.code,
        error_message: err.publicMessage,
        latency_ms: Date.now() - startedAt,
        billing_status: "not_billable",
        billable: false,
        credits_charged: 0,
      }),
      route,
      routingEvidenceSnapshot(routing)
    );
    return failureResult(err, requestId, requestedModel, routing);
  }

  // P1033 / P1053 — resume routes to:
  //   - native OpenAI tool-transcript models (GPT Golden Path, unchanged), OR
  //   - registered Gemini adapter resume models (P1051 conversion required)
  // Unsupported models still get tool_round_resume_unavailable (gate kept).
  // Raw role=tool must never be forwarded to emulated Gemini without conversion.
  if (resumeToolRound) {
    const resumeAttempts = resolveToolResumeAttempts({
      attempts: attempts.length > 0 ? attempts : [requestedModel],
    });
    if (resumeAttempts.length === 0) {
      const err = new ApiError({
        status: 400,
        message: TOOL_ROUND_RESUME_UNAVAILABLE_MESSAGE,
        publicMessage: TOOL_ROUND_RESUME_UNAVAILABLE_MESSAGE,
        code: TOOL_ROUND_RESUME_UNAVAILABLE_CODE,
        type: "invalid_request_error",
      });
      const routing = makeFailRouting({
        errorCode: TOOL_ROUND_RESUME_UNAVAILABLE_CODE,
        attemptedModels: attempts,
        fallbackReason: TOOL_ROUND_RESUME_UNAVAILABLE_CODE,
      });
      log.warn("cursor_tool_round_resume_unavailable", {
        requestId,
        route,
        requestedModel: requestedRaw,
        resolvedModel: requestedModel,
        attemptedModels: attempts,
        toolMessageCount: roundTrip.toolMessageCount,
        resumeToolRound: true,
        billing_status: "not_billable",
        credits_charged: 0,
      });
      await writeUsageLog(
        failedUsageLog({
          user_id: caller.userId,
          api_key_id: caller.apiKeyId,
          tenant_id: caller.tenantId,
          model: requestedRaw,
          status: "failed",
          request_id: requestId,
          error_code: TOOL_ROUND_RESUME_UNAVAILABLE_CODE,
          error_message: err.publicMessage,
          latency_ms: Date.now() - startedAt,
          billing_status: "not_billable",
          billable: false,
          credits_charged: 0,
        }),
        route,
        routingEvidenceSnapshot(routing)
      );
      return failureResult(err, requestId, requestedModel, routing);
    }
    if (
      resumeAttempts.length !== attempts.length ||
      resumeAttempts[0] !== attempts[0]
    ) {
      log.info("cursor_tool_resume_native_routing", {
        requestId,
        route,
        requestedModel: requestedRaw,
        priorAttempts: attempts,
        nativeResumeAttempts: resolveNativeToolResumeAttempts({
          attempts: attempts.length > 0 ? attempts : [requestedModel],
        }),
        resumeAttempts,
        resumeToolRound: true,
      });
    }
    attempts = resumeAttempts;
    // Resume must keep tools + role=tool transcript (never degrade-to-chat).
    // Gemini adapter path converts the transcript before upstream fetch.
    if (toolsDegradedToChat) {
      toolsDegradedToChat = false;
      upstreamBodySource = body;
      log.info("cursor_tool_resume_undegrade", {
        requestId,
        route,
        resumeToolRound: true,
      });
    }
  }

  if (toolsDegradedToChat) {
    timeoutPolicy = resolveUpstreamTimeoutPolicy({
      route,
      requestedModel: requestedRaw,
      resolvedModel: requestedModel,
      body: upstreamBodySource,
      clientStream,
    });
  }

  // P1024 — validate object tool_choice before any provider call.
  let forcedToolName: string | null = null;
  if (hasTools && !toolsDegradedToChat) {
    const forced = resolveForcedToolChoice({
      toolChoice: body.tool_choice,
      tools: body.tools,
    });
    if (forced.kind === "invalid") {
      const err = forcedToolChoiceClientError(forced.reason);
      const errorCode = err.code ?? TOOL_NAME_NOT_ALLOWED_CODE;
      const errorMessage = err.publicMessage;
      const routing = makeFailRouting({
        errorCode,
        attemptedModels: attempts,
        fallbackReason: "invalid_tool_choice",
      });
      log.warn("forced_tool_choice_invalid", {
        requestId,
        route,
        reason: forced.reason,
        code: errorCode,
        billing_status: "not_billable",
        credits_charged: 0,
      });
      await writeUsageLog(
        failedUsageLog({
          user_id: caller.userId,
          api_key_id: caller.apiKeyId,
          tenant_id: caller.tenantId,
          model: requestedRaw,
          status: "failed",
          request_id: requestId,
          error_code: errorCode,
          error_message: errorMessage,
          latency_ms: Date.now() - startedAt,
          billing_status: "not_billable",
          billable: false,
          credits_charged: 0,
        }),
        route,
        routingEvidenceSnapshot(routing)
      );
      return {
        ok: false,
        errorCode,
        errorMessage,
        requestId,
        httpStatus: err.status,
        routing,
      };
    }
    if (forced.kind === "forced") {
      forcedToolName = forced.name;
    }
  }

  if (input.idempotencyKey && caller.apiKeyId) {
    const replay = await lookupBillingIdempotency({
      apiKeyId: caller.apiKeyId,
      idempotencyKey: input.idempotencyKey,
      endpoint: route,
    });

    if (replay?.responseSnapshot) {
      log.info("chat_completion_idempotent_replay", {
        requestId: replay.requestId,
        route,
        idempotencyKey: input.idempotencyKey,
      });

      const snapshot = normalizeOpenAiFinishReasonOnChatCompletion(
        replay.responseSnapshot,
        { route }
      );
      const resolvedModel =
        typeof snapshot.model === "string"
          ? snapshot.model
          : requestedModel;

      return {
        ok: true,
        response: snapshot,
        creditsCharged: replay.creditsCharged,
        resolvedModel,
        requestedModel,
        requestId: replay.requestId || requestId,
      };
    }
  }

  try {
    const unlimited = isUnlimitedBillingUser(caller.userId);
    if (unlimited) {
      logUnlimitedBillingGranted(
        caller.userId,
        "TOKFAI_UNLIMITED_BILLING allowlist (admin/internal test only)",
        requestId
      );
    } else {
      await assertHasCredits(caller.userId);
      await assertCreditPeriodLimits(caller.userId, {
        apiKeyId: caller.apiKeyId,
        keyId: caller.keyId,
        tenantId: caller.tenantId,
      });
      // P982 — per-key trial model allowlist + trial/daily/monthly caps (before upstream).
      await assertTrialQuotaGuards({
        userId: caller.userId,
        apiKeyId: caller.apiKeyId,
        keyId: caller.keyId,
        tenantId: caller.tenantId,
        model: requestedModel,
        requestedRaw,
        requestId,
        route,
      });
    }

    const rawMaxOut =
      body.max_tokens ??
      (typeof body.max_completion_tokens === "number"
        ? body.max_completion_tokens
        : undefined);
    const maxOut = resolveMaxOutputTokens(rawMaxOut);
    // Conservative TPM reservation: prompt estimate + capped completion.
    const estimatedTokens = 1_024 + maxOut;
    await assertTokenBudget(limitKey, estimatedTokens);

    let heavyPermit: HeavyQueueAcquireResult | null = null;
    try {
      // P1080 — open early SSE before Heavy queue wait so stream clients are
      // not stuck on a bare JSON 429 / silent wait without response.created.
      if (input.onAfterPrecheck) {
        await input.onAfterPrecheck();
      }

      if (timeoutPolicy.isHeavy) {
        // P1080 — /v1/responses stream=true always uses bounded FIFO queue
        // (even when TOKFAI_HEAVY_QUEUE_ENABLED=false) so saturated concurrency
        // does not return a bare JSON 429 that disconnects stream clients.
        const queueEnabled =
          env.TOKFAI_HEAVY_QUEUE_ENABLED ||
          (clientStream && route === "/v1/responses");
        try {
          heavyPermit = await acquireHeavyResponsesPermit({
            limitKey,
            concurrencyLimit: env.TOKFAI_HEAVY_RESPONSES_MAX_CONCURRENCY,
            queueEnabled,
            maxWaitersPerKey: env.TOKFAI_HEAVY_QUEUE_MAX_WAITERS_PER_KEY,
            maxWaitersGlobal: env.TOKFAI_HEAVY_QUEUE_MAX_WAITERS_GLOBAL,
            waitTimeoutMs: env.TOKFAI_HEAVY_QUEUE_WAIT_TIMEOUT_MS,
            signal: input.abortSignal,
            requestId,
            route,
            model: requestedModel,
          });
        } catch (acquireErr) {
          if (acquireErr instanceof ApiError) {
            const routing = await logChatFailure({
              caller,
              requestId,
              requestedModel,
              requestedRaw,
              isAlias,
              attemptedModels: attempts,
              startedAt,
              err: acquireErr,
              route,
              timeoutMs: timeoutPolicy.upstreamTimeoutMs,
            });
            return failureResult(acquireErr, requestId, requestedModel, routing);
          }
          throw acquireErr;
        }
      }

      // After a queue wait, re-check dynamic limits before Provider.
      if (heavyPermit?.queued && !unlimited) {
        await assertHasCredits(caller.userId);
        await assertCreditPeriodLimits(caller.userId, {
          apiKeyId: caller.apiKeyId,
          keyId: caller.keyId,
          tenantId: caller.tenantId,
        });
        await assertTrialQuotaGuards({
          userId: caller.userId,
          apiKeyId: caller.apiKeyId,
          keyId: caller.keyId,
          tenantId: caller.tenantId,
          model: requestedModel,
          requestedRaw,
          requestId,
          route,
        });
        // TPM is already reserved before Heavy queue admission.
        // Re-reserving after wait would double-count the same request.
      }

      // P1059 — explicit gpt/gemini → transparent gateway.
      // P1061 — auto-pro → transparent carrier (routing only; no Agent rounds).
      const transparentExplicitModel = isTransparentExplicitModelRequest({
        requestedModel: requestedRaw,
        resolvedModel: requestedModel,
        canonicalId: requestedModel,
        isAlias,
      });
      const autoProTransparentCarrier = isAutoProTransparentCarrier({
        requestedModel: requestedRaw,
      });
      return await runProviderAttempts({
        caller,
        requestId,
        route,
        limitKey,
        body: upstreamBodySource,
        clientBody: body,
        toolsDegradedToChat,
        toolsFallbackApplied,
        supportsToolsRequested,
        resumeToolRound,
        incomingToolMessageCount: roundTrip.toolMessageCount,
        unmatchedToolCallIdCount: roundTrip.unmatchedToolCallIdCount,
        duplicateToolResultCount: toolTranscript.duplicateToolResultCount,
        orderViolationCount: toolTranscript.orderViolationCount,
        forcedToolName,
        requestedRaw,
        requestedModel,
        isAlias,
        attempts,
        startedAt,
        unlimited,
        idempotencyKey: input.idempotencyKey ?? null,
        timeoutPolicy,
        clientStream,
        allowFallback,
        transparentExplicitModel,
        autoProTransparentCarrier,
        abortSignal: input.abortSignal,
      });
    } finally {
      const releaseReason = input.abortSignal?.aborted
        ? "client_cancel"
        : "complete";
      heavyPermit?.release(releaseReason);
    }
  } catch (err) {
    if (err instanceof ApiError) {
      // P982 / period caps: precheck throws without usage_log — write not_billable row.
      if (
        TRIAL_QUOTA_ERROR_CODES.has(err.code ?? "") ||
        err.code === "daily_limit_exceeded" ||
        err.code === "quota_exceeded" ||
        err.code === "insufficient_credits" ||
        err.code === "daily_credit_limit_exceeded" ||
        err.code === "monthly_credit_limit_exceeded"
      ) {
        await logChatFailure({
          caller,
          requestId,
          requestedModel,
          requestedRaw,
          isAlias,
          attemptedModels: attempts,
          startedAt,
          err,
          route,
        });
        {
          const routeAudit = resolveUsageRouteAudit({ clientRoute: route });
          const routeLog = usageRouteAuditLogFields(routeAudit);
          logCommercialRequestTrace({
            phase: "guard",
            requestId,
            route,
            ...routeLog,
            userId: caller.userId,
            apiKeyId: caller.apiKeyId,
            model: requestedModel,
            status: "failed",
            creditsCharged: 0,
            errorCode: err.code ?? null,
          });
        }
      }
      return failureResult(
        err,
        requestId,
        requestedModel,
        makeFailRouting({
          errorCode: err.code,
          attemptedModels: attempts,
        })
      );
    }

    const serverRouting = makeFailRouting({
      errorCode: "server_error",
      attemptedModels: attempts,
    });
    await writeUsageLog(
      failedUsageLog({
        user_id: caller.userId,
        api_key_id: caller.apiKeyId,
        tenant_id: caller.tenantId,
        model: requestedModel,
        status: "failed",
        request_id: requestId,
        error_code: "server_error",
        error_message: "Internal error.",
        latency_ms: Date.now() - startedAt,
        billing_status: "not_billable",
        billable: false,
        credits_charged: 0,
      }),
      route,
      routingEvidenceSnapshot(serverRouting, { clientRoute: route })
    );

    log.error("chat_completion_failed", {
      ...routingEvidenceToLogFields(serverRouting, {
        route,
        status: 500,
        attemptedModel: attempts[0] ?? requestedModel,
        providerId: null,
        providerLabel: null,
        upstreamStatus: null,
        upstreamErrorCode: null,
      }),
      code: "server_error",
      message: "Internal error.",
    });

    return {
      ok: false,
      errorCode: "server_error",
      errorMessage: "Internal error.",
      requestId,
      httpStatus: 500,
      routing: serverRouting,
    };
  }
}

async function runProviderAttempts(args: {
  caller: ChatCaller;
  requestId: string;
  route: string;
  limitKey: string;
  /** Body forwarded upstream (tools may be stripped for P974 auto degrade). */
  body: ChatCompletionRequestBody;
  /** Original client body (for tools / guard logging). */
  clientBody: ChatCompletionRequestBody;
  toolsDegradedToChat: boolean;
  /** P1027 — true only when the capable attempt chain was reordered/injected. */
  toolsFallbackApplied: boolean;
  /** P1027 — true when client sent a non-empty tools array. */
  supportsToolsRequested: boolean;
  /**
   * P1033 — legal role=tool resume transcript. Prefer native providers;
   * skip first-turn AUTO arbitration; never forward raw tool transcript to
   * emulated_json without a compiler.
   * P1036 — may still run ONE Round-N continuation arbitration.
   */
  resumeToolRound: boolean;
  /** P1087 — total role=tool messages (Round-2 gate; 0 on first turn). */
  incomingToolMessageCount: number;
  /** P1036 — transcript anti-replay counters (0 on legal resume). */
  unmatchedToolCallIdCount: number;
  duplicateToolResultCount: number;
  orderViolationCount: number;
  /** Client object tool_choice forced function name (P1024), or null. */
  forcedToolName: string | null;
  requestedRaw: string;
  requestedModel: string;
  isAlias: boolean;
  attempts: string[];
  startedAt: number;
  unlimited: boolean;
  idempotencyKey: string | null;
  timeoutPolicy: ReturnType<typeof resolveUpstreamTimeoutPolicy>;
  clientStream: boolean;
  /** P7/P9 — body.allow_fallback for explicit model / invalid_request fallback. */
  allowFallback: boolean;
  /**
   * P1059 — explicit gpt / gemini request: bypass Agent orchestration
   * (intent arbitration / native repair / incomplete-task continuation /
   * resume system nudge).
   */
  transparentExplicitModel: boolean;
  /**
   * P1061 — auto-pro transparent carrier: same Agent-orchestration bypass as
   * P1059 after one model-routing decision. Client required/named tool_choice
   * remains protocol and is not bypassed.
   */
  autoProTransparentCarrier: boolean;
  /** P1080 — client disconnect aborts in-flight providerFetch. */
  abortSignal?: AbortSignal;
}): Promise<ExecuteChatCompletionResult> {
  const {
    caller,
    requestId,
    route,
    limitKey,
    body,
    clientBody,
    toolsDegradedToChat,
    toolsFallbackApplied,
    supportsToolsRequested,
    resumeToolRound,
    incomingToolMessageCount,
    unmatchedToolCallIdCount,
    duplicateToolResultCount,
    orderViolationCount,
    forcedToolName,
    requestedRaw,
    requestedModel,
    isAlias,
    attempts,
    startedAt,
    unlimited,
    idempotencyKey,
    timeoutPolicy,
    clientStream,
    allowFallback,
    transparentExplicitModel,
    autoProTransparentCarrier,
    abortSignal,
  } = args;

  // P1059 + P1061 — Agent orchestration bypass (not client protocol).
  const bypassAgentOrchestration =
    transparentExplicitModel || autoProTransparentCarrier;

  let lastError: ApiError | null = null;
  // P1059 — at most one selected + one bypass log per HTTP request.
  let transparentGatewaySelectedLogged = false;
  let transparentOrchestrationBypassLogged = false;
  // P1061 — at most one selected log per HTTP request; request-scoped
  // provider fetch counter (includes transport/provider fallback attempts).
  let autoProCarrierSelectedLogged = false;
  let autoProProviderAttemptCount = 0;
  // P1080 — at most one same-provider retry after responses stream no-output timeout.
  let responsesStreamNoOutputRetried = false;
  // P1100 — at most one same-provider transport retry when no secondary provider.
  let sameProviderTransportRetried = false;
  let transportAttemptsObserved = 0;
  // P10 — empty fallback pool: log fallback_provider_unavailable at most once.
  let fallbackUnavailableLogged = false;
  // P11 — true once we intentionally left the preferred primary for another provider.
  let providerFallbackActive = false;

  const logFallbackUnavailableOnce = (fields: Record<string, unknown>) => {
    if (fallbackUnavailableLogged) return;
    fallbackUnavailableLogged = true;
    log.warn("fallback_provider_unavailable", {
      ...fields,
      billing_status: "not_billable",
    });
  };

  for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex++) {
    const attemptModel = attempts[attemptIndex]!;
    const resolvedProviders = resolveProviderAttempts(attemptModel);
    const {
      providers: circuitFiltered,
      skippedDegraded,
      allDegraded,
    } = await filterProvidersByTimeoutCircuit(resolvedProviders, attemptModel);

    if (skippedDegraded.length > 0) {
      log.warn("chat_provider_circuit_skip_degraded", {
        requestId,
        route,
        requestedModel,
        resolvedModel: requestedModel,
        attemptModel,
        skippedProviderIds: skippedDegraded.map((p) => p.id),
        remainingProviderIds: circuitFiltered.map((p) => p.id),
        allDegraded,
      });
    }

    // P8 — auto-* skip providers with open health circuit; explicit models keep them.
    const {
      providers: providerAttempts,
      skippedUnhealthy,
      allUnhealthy,
    } = filterProvidersByHealth({
      providers: circuitFiltered,
      canonicalRequestedModel: requestedModel,
      requestId,
      route,
      attemptModel,
    });

    if (providerAttempts.length === 0) {
      const noSecondary = !isChatSecondaryProviderConfigured();
      if (allUnhealthy && requestedModel.trim().toLowerCase() === "auto-fast") {
        log.warn("auto_fast_no_healthy_provider", {
          requestId,
          route,
          requestedModel,
          attemptModel,
          skippedProviderIds: skippedUnhealthy.map((p) => p.id),
          reason: "circuit_open_no_healthy_provider",
          billing_status: "not_billable",
        });
      }
      if (noSecondary) {
        logFallbackUnavailableOnce({
          requestId,
          route,
          requestedModel,
          attemptModel,
          skippedProviderIds: skippedUnhealthy.map((p) => p.id),
          reason: allUnhealthy
            ? "circuit_open_no_healthy_provider"
            : "no_secondary_provider",
          message: NO_FALLBACK_PROVIDER_TIMEOUT_PUBLIC_MESSAGE,
        });
      } else if (allUnhealthy) {
        // Secondary configured but also open/unhealthy — nothing left to try.
        log.info("fallback_skipped_reason", {
          requestId,
          route,
          requestedModel,
          attemptModel,
          skippedProviderIds: skippedUnhealthy.map((p) => p.id),
          fallbackSkippedReason: "providers_exhausted",
          reason: "all_providers_unhealthy",
          billing_status: "not_billable",
        });
      }
      lastError = allUnhealthy
        ? ApiError.requestTimeout(
            "Upstream provider circuit open and no healthy provider available.",
            NO_FALLBACK_PROVIDER_TIMEOUT_PUBLIC_MESSAGE
          )
        : allUpstreamsUnavailableError();
      // P10 — auto-* with open primary + no secondary: fail fast, do not walk
      // the alias chain re-hitting the same unhealthy provider pool.
      if (
        allUnhealthy &&
        noSecondary &&
        isAutoRoutingAlias(requestedModel)
      ) {
        break;
      }
      if (isAlias && attemptIndex < attempts.length - 1) {
        continue;
      }
      break;
    }

    // P11 — circuit-open skip of primary: announce secondary as selected fallback.
    if (skippedUnhealthy.length > 0 && providerAttempts.length > 0) {
      providerFallbackActive = true;
      log.info("fallback_provider_selected", {
        requestId,
        route,
        requestedModel,
        attemptModel,
        fromProviderId: skippedUnhealthy[0]!.id,
        toProviderId: providerAttempts[0]!.id,
        reason: "circuit_open_skip",
        billing_status: "not_billable",
      });
    }

    // Sole provider already degraded: fail fast with model suggestions —
    // do not wait another ~45s, and do not invent a costlier model switch.
    // Exception: gemini-2.5-flash /v1/chat/completions may still recover via
    // upstream stream=true assemble (same model) — do not fail-fast that path.
    const gemini25FlashStreamFallbackPath =
      isGemini25FlashNonStreamStreamFallbackPath({
        clientStream,
        attemptModel,
        requestedModel,
        route,
      });
    if (
      allDegraded &&
      circuitFiltered.length === 1 &&
      !isAlias &&
      !gemini25FlashStreamFallbackPath
    ) {
      const degradedProvider = circuitFiltered[0]!;
      const unhealthyHint = isProviderCircuitOpen(degradedProvider.id)
        ? ` ${PROVIDER_TEMPORARILY_UNHEALTHY_HINT}`
        : "";
      const timeoutErr = ApiError.requestTimeout(
        "Upstream provider degraded after consecutive timeouts.",
        `${NO_FALLBACK_PROVIDER_TIMEOUT_PUBLIC_MESSAGE}${unhealthyHint}`.trim()
      );
      logProviderTimeoutStats({
        requestId,
        route,
        requestedModel,
        resolvedModel: requestedModel,
        providerId: degradedProvider.id,
        upstreamStatus: 504,
        upstreamErrorCode: "upstream_timeout",
        latencyMs: 0,
        timeoutMs: timeoutPolicy.upstreamTimeoutMs,
        billing_status: "not_billable",
        fallbackSkippedReason: "provider_model_degraded",
      });
      const routing = await logChatFailure({
        caller,
        requestId,
        requestedModel,
      requestedRaw,
      isAlias,
      attemptedModels: attempts,
        startedAt,
        err: timeoutErr,
        route,
        providerId: degradedProvider.id,
        timeoutMs: timeoutPolicy.upstreamTimeoutMs,
      });
      return failureResultWithSuggestions(timeoutErr, requestId, requestedModel, {
            routing,
        suggestSwitchModel: true,
      });
    }

    let modelAttemptFailed = false;

    for (
      let providerIndex = 0;
      providerIndex < providerAttempts.length;
      providerIndex++
    ) {
      const provider = providerAttempts[providerIndex]!;
      const attemptStartedAt = Date.now();

      const remainingTotalMs =
        timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt);
      if (remainingTotalMs <= 0) {
        const timeoutErr = ApiError.requestTimeout();
        if (isAlias && attemptIndex > 0) {
          const exhausted = allUpstreamsUnavailableError();
          const routing = await logChatFailure({
            caller,
            requestId,
            requestedModel,
      requestedRaw,
      isAlias,
      attemptedModels: attempts,
            startedAt,
            err: exhausted,
            lastAttempt: timeoutErr,
            route,
            providerId: provider.id,
            timeoutMs: timeoutPolicy.upstreamTimeoutMs,
          });
          return failureResultWithSuggestions(exhausted, requestId, requestedModel, {
            routing,
            suggestSwitchModel: true,
          });
        }
        const routing = await logChatFailure({
          caller,
          requestId,
          requestedModel,
      requestedRaw,
      isAlias,
      attemptedModels: attempts,
          startedAt,
          err: timeoutErr,
          route,
          providerId: provider.id,
          timeoutMs: timeoutPolicy.upstreamTimeoutMs,
        });
        return failureResultWithSuggestions(timeoutErr, requestId, requestedModel, {
            routing,
            suggestSwitchModel: true,
          });
      }

      if (!(await tryAcquireGlobalUpstream())) {
        const err = ApiError.gatewayOverloaded();
        await logGatewayOverloaded({
          caller,
          requestId,
          err,
          limitKey,
          keyInflight: 0,
          globalInflight: 0,
          requestedModel,
          startedAt,
        });
        const overloadedRouting = buildFailureRoutingEvidence({
          requestId,
          requestedRaw,
          canonicalId: requestedModel,
          isAlias,
          attemptedModels: attempts,
          latencyMs: Date.now() - startedAt,
          errorCode: err.code ?? "gateway_overloaded",
          fallbackReason: "gateway_overloaded",
        });
        return failureResult(err, requestId, requestedModel, overloadedRouting);
      }

      try {
        const hasToolsClient = requestHasTools(clientBody);
        const toolMode: ToolCallingMode =
          hasToolsClient && !toolsDegradedToChat
            ? resolveToolCallingMode(provider.id, attemptModel)
            : "unsupported";

        if (
          hasToolsClient &&
          !toolsDegradedToChat &&
          toolMode === "unsupported"
        ) {
          throw toolIntentApiError(TOOL_EMULATION_UNAVAILABLE_CODE);
        }

        // P1033 — never start a request already in emulated_json with a raw
        // role=tool transcript. P1040 continuation may switch native→emulated
        // only after compileEmulatedResumeTranscript sanitizes history.
        // P1053 — registered Gemini adapter models may resume after P1051
        // conversion (applied at upstream body build below).
        if (
          resumeToolRound &&
          toolMode === "emulated_json" &&
          !isRegisteredGeminiAdapterToolResumeModel(attemptModel)
        ) {
          throw new ApiError({
            status: 400,
            message: TOOL_ROUND_RESUME_UNAVAILABLE_MESSAGE,
            publicMessage: TOOL_ROUND_RESUME_UNAVAILABLE_MESSAGE,
            code: TOOL_ROUND_RESUME_UNAVAILABLE_CODE,
            type: "invalid_request_error",
          });
        }

        // P1020 — active mode may switch native → emulated_json once for
        // controlled repair; reported tool_calling_mode follows the mode that
        // produced the final success (or the last attempt on failure).
        // P1047 — under tool_choice=auto/missing, valid native text or
        // tool_calls is final unless P1048 explicit tool execution intent.
        // Strict/required/named still use ONE controlled emulated_json repair.
        let activeToolMode: ToolCallingMode = toolMode;
        let repairAttempted = false;
        let autoIntentArbitrationAttempted = false;
        let continuationArbitrationAttempted = false;
        let autoIntentArbitrationInFlight = false;
        let continuationArbitrationInFlight = false;
        let savedNativeForArbitration: Record<string, unknown> | null = null;
        // P1055 — at most one native tool_choice repair before emulated_json.
        let nativeToolRepairAttempted = false;
        let nativeToolRepairInFlight = false;
        let nativeToolRepairSucceeded = false;
        let nativeRepairSelection: NativeRepairToolSelection | null = null;
        // P1087 — at most one Responses auto→required compatibility retry.
        // Protocol bridge only; never executes tools; never invents tool_calls.
        let codexAutoToolRetryAttempted = false;
        let codexAutoToolRetryInFlight = false;
        let savedNativeForCodexAutoRetry: Record<string, unknown> | null = null;
        let savedNativeDataForCodexAutoRetry: ChatCompletionResponse | null =
          null;
        let codexAutoRetryOriginalFinishReason: string | null = null;
        // P1115 — log explicit opt-in tool_choice rewrite at most once / attempt.
        let codexExplicitToolChoicePolicyLogged = false;
        // P1090 — at most one GRSAI tool-call JSON compatibility fallback after
        // native required retry still returns stop/no tool_calls.
        let grsaiToolCompatFallbackAttempted = false;
        let grsaiToolCompatFallbackInFlight = false;
        let grsaiToolCompatFallbackSelectedName: string | null = null;
        let grsaiToolCompatFallbackAllowedHashes: string[] = [];
        let grsaiToolCompatFallbackToolsCount = 0;
        // P1048 — real toolIntentCompiler result (not hasTools alone).
        // P1059 / P1061 — still compute for telemetry / bypass reason;
        // orchestration gates ignore it when bypassAgentOrchestration is true.
        const toolIntentDetection = detectExplicitToolExecutionIntent({
          messages: (clientBody as { messages?: unknown }).messages,
          tools: (clientBody as { tools?: unknown }).tools,
        });
        const toolIntentDetected = bypassAgentOrchestration
          ? false
          : toolIntentDetection.detected;
        const noteTransparentOrchestrationBypass = (reason: string) => {
          if (!transparentExplicitModel || transparentOrchestrationBypassLogged) {
            return;
          }
          transparentOrchestrationBypassLogged = true;
          log.info("transparent_gateway_agent_orchestration_bypassed", {
            requestId,
            route,
            requestedModel: requestedRaw,
            resolvedModel: attemptModel,
            providerId: provider.id,
            transparentGateway: true,
            reason,
            billing_status: "not_billable",
            credits_charged: 0,
          });
        };
        if (transparentExplicitModel && !transparentGatewaySelectedLogged) {
          transparentGatewaySelectedLogged = true;
          log.info("transparent_gateway_selected", {
            requestId,
            route,
            requestedModel: requestedRaw,
            resolvedModel: attemptModel,
            providerId: provider.id,
            transparentGateway: true,
            resumeToolRound,
            billing_status: "not_billable",
            credits_charged: 0,
          });
        }
        if (autoProTransparentCarrier && !autoProCarrierSelectedLogged) {
          autoProCarrierSelectedLogged = true;
          log.info("auto_pro_transparent_carrier_selected", {
            requestId,
            route,
            requestedModel: requestedRaw,
            resolvedModel: requestedModel,
            attemptedModel: attemptModel,
            hasTools: hasToolsClient,
            toolChoiceKind: toolChoiceKind(
              (clientBody as { tool_choice?: unknown }).tool_choice
            ),
            autoProTransparentCarrier: true,
            billing_status: "not_billable",
            credits_charged: 0,
          });
        }
        // P1030 — request-scoped billable usage components for this
        // provider/model attempt only (discarded on provider fallback throw).
        const billableUsageComponents: BillableUsageComponent[] = [];
        // Definite assignment: loop always assigns before success path, but
        // closure-based arbitration restore is opaque to tsc control flow.
        let data = null as unknown as ChatCompletionResponse;
        let upstreamId: string | null = null;
        let viaStreamFallback = false;
        let normalizedData: Record<string, unknown> = {};
        let upstreamReturnedToolCalls = false;
        let upstreamBody: Record<string, unknown> = {};

        const pushBillableUsageComponent = (
          stage: BillableUsageStage,
          args: {
            dataUsage: ChatCompletionUsage | undefined;
            requestBody: Record<string, unknown>;
            responseBody: Record<string, unknown>;
          }
        ) => {
          if (hasBillableUsageStage(billableUsageComponents, stage)) return;
          const resolved = resolveChatAttemptUsage({
            providerId: provider.id,
            dataUsage: args.dataUsage,
            requestBody: args.requestBody,
            responseBody: args.responseBody,
          });
          billableUsageComponents.push({
            stage,
            providerId: provider.id,
            attemptedModel: attemptModel,
            billableModel: attemptModel,
            usage: cloneNormalizedUsage(resolved.usage),
          });
        };

        const anyArbitrationInFlight = () =>
          autoIntentArbitrationInFlight || continuationArbitrationInFlight;

        const logAutoArbitration = (fields: {
          arbitrationResult:
            | "tool_calls"
            | "assistant_text"
            | "invalid"
            | "timeout"
            | "transport_failure"
            | "duplicate_replay";
          toolCallCount: number;
          fallbackToOriginalText: boolean;
          kind?: "first_turn" | "continuation";
        }) => {
          const kind =
            fields.kind ??
            (continuationArbitrationAttempted ? "continuation" : "first_turn");
          log.info(
            kind === "continuation"
              ? "cursor_tool_continuation_arbitration"
              : "native_auto_no_tool_intent_arbitration",
            {
              requestId,
              route,
              providerId: provider.id,
              attemptedModel: attemptModel,
              activeToolMode,
              hasTools: hasToolsClient,
              toolChoice: toolChoiceSummary(clientBody),
              arbitrationAttempted: true,
              arbitrationResult: fields.arbitrationResult,
              toolCallCount: fields.toolCallCount,
              fallbackToOriginalText: fields.fallbackToOriginalText,
              resumeToolRound,
              billing_status: "not_billable",
              credits_charged: 0,
              freshRemainingTotalMs: Math.max(
                0,
                timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt)
              ),
            }
          );
        };

        const restoreNativeAfterArbitrationFailure = (result:
          | "invalid"
          | "timeout"
          | "transport_failure"
          | "duplicate_replay") => {
          if (!savedNativeForArbitration) {
            throw new Error(
              "P1028/P1036: missing saved native response for arbitration fallback"
            );
          }
          normalizedData = savedNativeForArbitration;
          upstreamReturnedToolCalls = responseHasToolCalls(normalizedData);
          activeToolMode = "native";
          autoIntentArbitrationInFlight = false;
          continuationArbitrationInFlight = false;
          logAutoArbitration({
            arbitrationResult: result,
            toolCallCount: 0,
            fallbackToOriginalText: true,
          });
        };

        // Emulated path may do one same-provider repair retry (no debit yet).
        // Native strict may do one controlled emulated_json repair (P1020).
        // Native auto may do one intent arbitration (P1028).
        // P1019 — recompute remaining budget every loop iteration (including repair).
        let lastFreshRemainingTotalMs = remainingTotalMs;
        for (;;) {
          const freshRemainingTotalMs =
            timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt);
          lastFreshRemainingTotalMs = freshRemainingTotalMs;
          if (freshRemainingTotalMs <= 0) {
            throw ApiError.requestTimeout();
          }

          // P9 — GRSAI: sanitize messages/roles before whitelist normalize so
          // context/developer/tool roles are converted before role→user fallback.
          // Keep tools on the body for local orchestration; outbound strip is later.
          let bodyForUpstreamBuild = body;
          if (isGrsaiChatProvider(provider.id)) {
            const preSanitized = sanitizeChatBodyForProvider(
              provider.id,
              body as unknown as Record<string, unknown>,
              { phase: "messages" }
            );
            logChatBodySanitized({
              requestId,
              providerId: provider.id,
              result: preSanitized,
            });
            if (!preSanitized.ok) {
              throw ApiError.badRequest(
                preSanitized.message,
                "invalid_request_error"
              );
            }
            bodyForUpstreamBuild = preSanitized.body as ChatCompletionRequestBody;
          }

          upstreamBody = buildUpstreamChatBody(bodyForUpstreamBuild, attemptModel);

          // P1115 — explicit opt-in: transparent /v1/responses auto|missing +
          // tools → outbound tool_choice=required on the first provider fetch.
          // Does not open a second fetch; does not inspect prompts/paths.
          // Skip while any in-flight repair/retry already owns tool_choice.
          if (
            !codexAutoToolRetryInFlight &&
            !grsaiToolCompatFallbackInFlight &&
            !nativeToolRepairInFlight &&
            !autoIntentArbitrationInFlight &&
            !continuationArbitrationInFlight &&
            !repairAttempted
          ) {
            const policyName = resolveCodexExplicitToolChoicePolicy(
              process.env.TOKFAI_CODEX_TOOL_CHOICE_POLICY ??
                env.TOKFAI_CODEX_TOOL_CHOICE_POLICY
            );
            const policyResult = applyCodexExplicitToolChoicePolicy({
              route,
              transparentGateway: bypassAgentOrchestration,
              toolsCount: countTools(
                (clientBody as { tools?: unknown }).tools
              ),
              toolChoice: (upstreamBody as { tool_choice?: unknown })
                .tool_choice,
              policy: policyName,
            });
            if (policyResult.applied) {
              upstreamBody = {
                ...upstreamBody,
                tool_choice: policyResult.toolChoice,
              };
            }
            if (
              !codexExplicitToolChoicePolicyLogged &&
              (policyResult.applied ||
                (policyName === "required_when_tools_present" &&
                  policyResult.reason !== "policy_preserve_auto"))
            ) {
              codexExplicitToolChoicePolicyLogged = true;
              log.info("codex_explicit_tool_choice_policy", {
                requestId,
                route,
                policy: policyResult.policy,
                applied: policyResult.applied,
                reason: policyResult.reason,
                toolsCount: countTools(
                  (clientBody as { tools?: unknown }).tools
                ),
                toolChoiceBefore: policyResult.beforeKind,
                toolChoiceAfter: policyResult.afterKind,
                clientType: bypassAgentOrchestration
                  ? "transparent_codex_like"
                  : "other",
                billing_status: "not_billable",
                credits_charged: 0,
              });
            }
          }

          if (activeToolMode === "emulated_json") {
            // P1040 — continuation arbitration only: sanitize Cursor tool
            // transcript to plain-text context before emulated_json compile.
            // First-turn P1028 / P1020 repair keep compileEmulatedUpstreamBody.
            // P1048 — explicit tool-intent repair forces required tool_choice
            // so the second provider pass must emit legal tool_calls.
            // P1049 — incomplete multi-step continuation also forces required
            // for exactly one resume repair (still capped at one per HTTP).
            // P1053 — Gemini adapter resume: convert OpenAI tool transcript via
            // P1051 before emulated compile (never send raw role=tool).
            const forceRequiredToolIntent =
              (autoIntentArbitrationInFlight && toolIntentDetected) ||
              continuationArbitrationInFlight;
            const compileClientBody = forceRequiredToolIntent
              ? {
                  ...(clientBody as Record<string, unknown>),
                  tool_choice: "required",
                }
              : (clientBody as Record<string, unknown>);
            if (
              resumeToolRound &&
              isRegisteredGeminiAdapterToolResumeModel(attemptModel)
            ) {
              const adapted =
                applyGeminiAdapterToolResumeToUpstreamChatBody(upstreamBody);
              upstreamBody = adapted.body;
              if (adapted.converted) {
                log.info("gemini_adapter_tool_resume_converted", {
                  requestId,
                  route,
                  providerId: provider.id,
                  attemptModel,
                  resumeToolRound: true,
                  geminiAdapterResumeConverted: true,
                  billing_status: "not_billable",
                  credits_charged: 0,
                });
              }
              upstreamBody = compileEmulatedUpstreamBody(
                upstreamBody,
                compileClientBody,
                {
                  repair:
                    repairAttempted || forceRequiredToolIntent,
                }
              );
            } else if (
              resumeToolRound &&
              continuationArbitrationInFlight
            ) {
              upstreamBody = compileEmulatedResumeTranscript(
                upstreamBody,
                compileClientBody,
                {
                  repair:
                    repairAttempted || forceRequiredToolIntent,
                }
              );
            } else {
              upstreamBody = compileEmulatedUpstreamBody(
                upstreamBody,
                compileClientBody,
                {
                  repair:
                    repairAttempted || forceRequiredToolIntent,
                }
              );
            }
          } else if (
            nativeToolRepairInFlight &&
            nativeRepairSelection &&
            activeToolMode === "native"
          ) {
            // P1055 — request-scoped native repair clone only (never clientBody).
            const repaired = applyNativeToolRepairToUpstreamBody({
              upstreamBody,
              selection: nativeRepairSelection,
              providerId: provider.id,
            });
            upstreamBody = repaired.body;
          } else if (codexAutoToolRetryInFlight && activeToolMode === "native") {
            // P1087 / P1088 — same tools/messages; only flip tool_choice → required.
            const toolChoiceBefore = summarizeCodexRetryToolChoice(
              upstreamBody.tool_choice
            );
            upstreamBody = applyCodexAutoToolRetryRequiredChoice(upstreamBody);
            const toolChoiceAfter = summarizeCodexRetryToolChoice(
              upstreamBody.tool_choice
            );
            log.info("codex_auto_tool_retry_attempt_started", {
              requestId,
              route,
              providerId: provider.id,
              attemptedModel: attemptModel,
              toolsCount: countTools(
                (clientBody as { tools?: unknown }).tools
              ),
              retryToolChoiceBefore: toolChoiceBefore,
              retryToolChoiceAfter: toolChoiceAfter,
              retryProviderFetchStarted: true,
              retryProviderReturnedToolCalls: false,
              retryResultSelectedForResponse: false,
              originalFinishReason: codexAutoRetryOriginalFinishReason,
              originalHadToolCalls: false,
              billing_status: "not_billable",
              credits_charged: 0,
            });
          } else if (grsaiToolCompatFallbackInFlight) {
            // P1090 — provider-adapter JSON tool-call fetch (not Agent arbitration).
            const built = buildGrsaiToolCompatFallbackUpstreamBody(
              upstreamBody,
              clientBody as Record<string, unknown>
            );
            upstreamBody = built.body;
            grsaiToolCompatFallbackSelectedName = built.selectedToolName;
            grsaiToolCompatFallbackAllowedHashes = built.allowedToolNameHashes;
            grsaiToolCompatFallbackToolsCount = built.toolsCount;
            log.info("grsai_tool_compat_fallback_provider_fetch_started", {
              requestId,
              route,
              providerId: provider.id,
              model: attemptModel,
              toolsCount: built.toolsCount,
              allowedToolNameHashes: built.allowedToolNameHashes,
              fallbackSelected: true,
              selectedToolHash: hashToolNameForLog(built.selectedToolName),
              billing_status: "not_billable",
              credits_charged: 0,
            });
          } else if (
            shouldAdaptGrsaiNativeObjectToolChoice({
              providerId: provider.id,
              toolCallingMode: activeToolMode,
              forcedToolName,
            })
          ) {
            // P1024 — GRSAI rejects object tool_choice; adapt a copy only.
            const adapted = adaptGrsaiNativeForcedToolChoiceBody(
              upstreamBody,
              forcedToolName!
            );
            upstreamBody = adapted.body;
            log.info("grsai_native_tool_choice_object_adapted", {
              requestId,
              route,
              providerId: provider.id,
              attemptModel,
              toolChoiceObjectAdapted: true,
              forcedToolName: adapted.forcedToolName,
              outboundToolCount: adapted.outboundToolCount,
            });
          }

          // P1043 — Native Resume Fast Path: request-scoped upstream copy only.
          // Does not mutate clientBody / original transcript; does not force tools.
          // P1059 / P1061 — transparent paths: no task-completeness system nudge.
          const resumeFastPathEligible = shouldApplyNativeResumeFastPath({
            resumeToolRound,
            activeToolMode,
            hasToolsClient,
            toolChoice: (clientBody as { tool_choice?: unknown }).tool_choice,
          });
          if (bypassAgentOrchestration && resumeFastPathEligible) {
            if (transparentExplicitModel) {
              noteTransparentOrchestrationBypass(
                "native_resume_continuation_nudge"
              );
            }
          } else if (resumeFastPathEligible) {
            const fastPath = applyNativeResumeFastPathInstruction(upstreamBody);
            upstreamBody = fastPath.body;
            log.info("native_resume_fastpath_instruction_applied", {
              requestId,
              route,
              providerId: provider.id,
              attemptModel,
              activeToolMode,
              resumeToolRound,
              nativeResumeFastPathApplied: true,
              billing_status: "not_billable",
              credits_charged: 0,
            });
          }

          if (
            attemptIndex === 0 &&
            !repairAttempted &&
            !autoIntentArbitrationAttempted
          ) {
            const droppedKeys = droppedUpstreamChatKeysForAudit(
              clientBody as Record<string, unknown>
            );
            if (droppedKeys.length > 0) {
              log.info("upstream_chat_body_keys_dropped", {
                requestId,
                route,
                droppedKeys: droppedKeys.slice(0, 40),
                droppedKeyCount: droppedKeys.length,
              });
            }
          }

          // P9 — GRSAI outbound sanitizer (last mutation before fetch).
          {
            const sanitized = sanitizeChatBodyForProvider(
              provider.id,
              upstreamBody as Record<string, unknown>
            );
            logChatBodySanitized({
              requestId,
              providerId: provider.id,
              result: sanitized,
            });
            if (!sanitized.ok) {
              throw ApiError.badRequest(
                sanitized.message,
                "invalid_request_error"
              );
            }
            upstreamBody = sanitized.body as typeof upstreamBody;
          }

          const perAttemptTimeoutMs = Math.min(
            timeoutPolicy.upstreamTimeoutMs,
            freshRemainingTotalMs
          );

          const useGemini25FlashStreamFallback =
            isGemini25FlashNonStreamStreamFallbackPath({
              clientStream,
              attemptModel,
              requestedModel,
              route,
            });

          const idleTimeoutMs =
            clientStream && !useGemini25FlashStreamFallback
              ? Math.min(timeoutPolicy.idleTimeoutMs, freshRemainingTotalMs)
              : undefined;

          const logCtx = {
            requestId,
            route,
            model: attemptModel,
            requestedModel,
            resolvedModel: requestedModel,
            providerId: provider.id,
          };

          // P1043 / P1055 — stage timing for native / native-repair / arbitration.
          const resolveProviderFetchStage = ():
            | "native"
            | "native_repair"
            | "first_turn_arbitration"
            | "continuation_arbitration"
            | "repair" => {
            if (continuationArbitrationInFlight) {
              return "continuation_arbitration";
            }
            if (autoIntentArbitrationInFlight) {
              return "first_turn_arbitration";
            }
            if (nativeToolRepairInFlight && activeToolMode === "native") {
              return "native_repair";
            }
            if (repairAttempted && activeToolMode === "emulated_json") {
              return "repair";
            }
            return "native";
          };
          const logProviderFetchStageTiming = (
            stage:
              | "native"
              | "native_repair"
              | "first_turn_arbitration"
              | "continuation_arbitration"
              | "repair",
            stageStartedAt: number
          ) => {
            const elapsedMs = Date.now() - stageStartedAt;
            const fields: Record<string, unknown> = {
              requestId,
              route,
              providerId: provider.id,
              attemptModel,
              activeToolMode,
              resumeToolRound,
              stage,
              elapsedMs,
              freshRemainingTotalMs: Math.max(
                0,
                timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt)
              ),
              billing_status: "not_billable",
              credits_charged: 0,
            };
            if (stage === "native") fields.native_elapsed_ms = elapsedMs;
            if (stage === "native_repair") {
              fields.native_repair_elapsed_ms = elapsedMs;
            }
            if (stage === "continuation_arbitration") {
              fields.continuation_arbitration_elapsed_ms = elapsedMs;
            }
            if (stage === "first_turn_arbitration") {
              fields.first_turn_arbitration_elapsed_ms = elapsedMs;
            }
            if (stage === "repair") fields.repair_elapsed_ms = elapsedMs;
            log.info("provider_fetch_stage_timing", fields);
          };

          const fetchStage = resolveProviderFetchStage();
          const stageStartedAt = Date.now();
          if (autoProTransparentCarrier) {
            autoProProviderAttemptCount += 1;
          }

          // P1062 — numeric-only provider-boundary size diagnostics (no content).
          {
            const byteDiag = measureChatCompletionBodyBytes({
              clientBody,
              upstreamBody,
            });
            log.info("chat_body_byte_diagnostics", {
              requestId,
              route,
              model: attemptModel,
              requestedModel,
              resolvedModel: attemptModel,
              providerId: provider.id,
              clientBodyByteLength: byteDiag.clientBodyByteLength,
              upstreamBodyByteLength: byteDiag.upstreamBodyByteLength,
              messagesByteLength: byteDiag.messagesByteLength,
              toolsByteLength: byteDiag.toolsByteLength,
              toolsCount: byteDiag.toolsCount,
              largestToolSchemaBytes: byteDiag.largestToolSchemaBytes,
              messageCount: byteDiag.messageCount,
              billing_status: "not_billable",
              credits_charged: 0,
            });
          }

          // P1116R2 / P1119 — privacy-safe wire proof at provider boundary
          // (enums / counts / name hashes / schema byte lengths only).
          {
            const wire = summarizeOutboundToolChoiceWire({
              inboundToolChoice: (clientBody as { tool_choice?: unknown })
                .tool_choice,
              outboundToolChoice: (upstreamBody as { tool_choice?: unknown })
                .tool_choice,
              outboundTools: (upstreamBody as { tools?: unknown }).tools,
              route,
            });
            log.info("upstream_tool_choice_wire", {
              requestId,
              route,
              providerId: provider.id,
              requestedModel: requestedRaw,
              resolvedModel: attemptModel,
              toolsCount: wire.tools.toolsCount,
              inboundToolChoiceKind: wire.inboundToolChoiceKind,
              outboundToolChoiceKind: wire.outboundToolChoiceKind,
              toolChoiceBefore: wire.inboundToolChoiceKind,
              toolChoiceAfter: wire.outboundToolChoiceKind,
              outboundToolChoiceShape: wire.outboundToolChoiceShape.shape,
              outboundToolChoiceTypeToken:
                wire.outboundToolChoiceShape.typeToken,
              toolTypesSummary: wire.tools.toolTypesSummary,
              hasFunctionTools: wire.tools.hasFunctionTools,
              hasUnsupportedToolTypes: wire.tools.hasUnsupportedToolTypes,
              unsupportedToolTypeCount: wire.tools.unsupportedToolTypeCount,
              bodyShape: wire.tools.bodyShape,
              toolNameHashes: wire.schema.toolNameHashes,
              parametersByteLengths: wire.schema.parametersByteLengths,
              largestParametersBytes: wire.schema.largestParametersBytes,
              totalParametersBytes: wire.schema.totalParametersBytes,
              missingNameCount: wire.schema.missingNameCount,
              missingParametersCount: wire.schema.missingParametersCount,
              inputSchemaPresentCount: wire.schema.inputSchemaPresentCount,
              emptyParametersStubCount: wire.schema.emptyParametersStubCount,
              nonFunctionPassthroughCount:
                wire.schema.nonFunctionPassthroughCount,
              billing_status: "not_billable",
              credits_charged: 0,
            });
          }

          try {
            if (useGemini25FlashStreamFallback) {
              // Never invent budget above the fresh remaining total.
              if (freshRemainingTotalMs <= 0) {
                throw ApiError.requestTimeout(
                  "Upstream provider timed out.",
                  "上游模型响应超时，请稍后重试或切换模型。"
                );
              }
              if (freshRemainingTotalMs <= 5_000 && allDegraded && clientStream) {
                throw ApiError.requestTimeout(
                  "Upstream provider timed out.",
                  "上游模型响应超时，请稍后重试或切换模型。"
                );
              }
              const streamWallMs = Math.min(
                freshRemainingTotalMs,
                Math.max(1, freshRemainingTotalMs)
              );
              const streamIdleMs = Math.min(
                timeoutPolicy.idleTimeoutMs,
                streamWallMs,
                freshRemainingTotalMs
              );
              const nativeTimeoutMs = Math.min(
                freshRemainingTotalMs,
                clientStream
                  ? Math.min(20_000, perAttemptTimeoutMs)
                  : perAttemptTimeoutMs
              );
              const nativeNonStreamAvailable = !(allDegraded && clientStream);

              log.info("chat_gemini25_flash_prefer_native_nonstream", {
                requestId,
                route,
                requestedModel,
                attemptModel,
                providerId: provider.id,
                clientStream,
                nativeNonStreamAvailable,
                nativeTimeoutMs,
                streamWallMs,
                streamIdleMs,
                freshRemainingTotalMs,
                repairAttempted,
                billing_status: "not_billable",
              });

              const fetched =
                await providerFetchChatPreferNativeNonStream<ChatCompletionResponse>(
                  provider,
                  provider.chatPath,
                  {
                    method: "POST",
                    json: upstreamBody,
                    timeoutMs: nativeTimeoutMs,
                    nativeNonStreamAvailable,
                    allowStreamAssembleFallback: true,
                    isStreamAssembleEligible:
                      isGemini25FlashStreamFallbackEligible,
                    streamAssembleTimeoutMs: streamWallMs,
                    streamAssembleIdleTimeoutMs: streamIdleMs,
                  },
                  logCtx
                );
              if (fetched.viaStreamAssemble) {
                log.warn("chat_gemini25_flash_nonstream_stream_fallback", {
                  requestId,
                  route,
                  requestedModel,
                  attemptModel,
                  providerId: provider.id,
                  reason: nativeNonStreamAvailable
                    ? "native_nonstream_failed"
                    : "native_nonstream_unavailable",
                  clientStream,
                  billing_status: "not_billable",
                  remainingMs: freshRemainingTotalMs,
                  streamWallMs,
                  streamIdleMs,
                });
              }
              data = fetched.data;
              upstreamId = fetched.upstreamId;
              viaStreamFallback = fetched.viaStreamAssemble;
            } else {
              log.info("chat_provider_attempt_budget", {
                requestId,
                route,
                providerId: provider.id,
                attemptModel,
                repairAttempted,
                freshRemainingTotalMs,
                perAttemptTimeoutMs,
                idleTimeoutMs: idleTimeoutMs ?? null,
                billing_status: "not_billable",
              });
              if (abortSignal?.aborted) {
                throw ApiError.clientAborted();
              }
              const fetchOpts = {
                method: "POST" as const,
                json: upstreamBody,
                timeoutMs: perAttemptTimeoutMs,
                ...(idleTimeoutMs != null ? { idleTimeoutMs } : {}),
                ...(abortSignal ? { abortSignal } : {}),
              };
              let fetched: {
                data: ChatCompletionResponse;
                upstreamId: string | null;
              };
              try {
                fetched = await providerFetch<ChatCompletionResponse>(
                  provider,
                  provider.chatPath,
                  fetchOpts,
                  logCtx
                );
              } catch (firstFetchErr) {
                // P1080 — one same-provider retry on responses stream no-output
                // timeout when budget remains inside the ~120s client window.
                const canRetryNoOutput =
                  !responsesStreamNoOutputRetried &&
                  route === "/v1/responses" &&
                  clientStream &&
                  bypassAgentOrchestration &&
                  !requestHasTools(clientBody) &&
                  timeoutPolicy.reason === "responses_stream_no_output_guard" &&
                  firstFetchErr instanceof ApiError &&
                  firstFetchErr.code === "upstream_timeout" &&
                  !abortSignal?.aborted;
                const remainingForRetry =
                  timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt);
                if (canRetryNoOutput && remainingForRetry > 15_000) {
                  responsesStreamNoOutputRetried = true;
                  const retryTimeoutMs = Math.min(
                    perAttemptTimeoutMs,
                    remainingForRetry - 5_000
                  );
                  log.info("responses_stream_no_output_retry", {
                    requestId,
                    route,
                    providerId: provider.id,
                    attemptModel,
                    retryTimeoutMs,
                    remainingForRetry,
                    billing_status: "not_billable",
                    credits_charged: 0,
                  });
                  fetched = await providerFetch<ChatCompletionResponse>(
                    provider,
                    provider.chatPath,
                    {
                      ...fetchOpts,
                      timeoutMs: retryTimeoutMs,
                      ...(idleTimeoutMs != null
                        ? {
                            idleTimeoutMs: Math.min(
                              idleTimeoutMs,
                              retryTimeoutMs
                            ),
                          }
                        : {}),
                    },
                    logCtx
                  );
                } else {
                  throw firstFetchErr;
                }
              }
              data = fetched.data;
              upstreamId = fetched.upstreamId;
            }
          } catch (fetchErr) {
            logProviderFetchStageTiming(fetchStage, stageStartedAt);
            // P1090 — compat fallback transport/timeout: never blank fake-success.
            if (grsaiToolCompatFallbackInFlight) {
              grsaiToolCompatFallbackInFlight = false;
              const remainingAfterFetch =
                timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt);
              const isTotalTimeout =
                remainingAfterFetch <= 0 ||
                (fetchErr instanceof ApiError &&
                  fetchErr.upstreamErrorSnippet === "total_request_timeout");
              if (isTotalTimeout && abortSignal?.aborted) {
                throw ApiError.clientAborted();
              }
              if (isTotalTimeout) {
                throw fetchErr instanceof ApiError &&
                  fetchErr.code === "upstream_timeout"
                  ? fetchErr
                  : ApiError.requestTimeout();
              }
              log.warn("grsai_tool_compat_fallback_parse_failed", {
                requestId,
                route,
                providerId: provider.id,
                model: attemptModel,
                toolsCount: grsaiToolCompatFallbackToolsCount,
                allowedToolNameHashes: grsaiToolCompatFallbackAllowedHashes,
                fallbackSelected: true,
                fallbackParseSucceeded: false,
                selectedToolHash: grsaiToolCompatFallbackSelectedName
                  ? hashToolNameForLog(grsaiToolCompatFallbackSelectedName)
                  : undefined,
                status: 502,
                finishReason:
                  fetchErr instanceof ApiError &&
                  fetchErr.code === "upstream_timeout"
                    ? "upstream_timeout"
                    : "transport_failure",
                billing_status: "not_billable",
                credits_charged: 0,
                upstreamErrorCode: TOOL_CALL_NOT_GENERATED_CODE,
              });
              throw new ApiError({
                status: 502,
                message:
                  "GRSAI tool-call compatibility fallback failed to return a usable tool call.",
                code: TOOL_CALL_NOT_GENERATED_CODE,
                type: "upstream_error",
                publicMessage:
                  "模型在 tool_choice=required 兼容重试后仍未返回 tool_calls（空白响应）。请改用已验证支持 tool calling 的模型，或显式指定 tool_choice。",
                upstreamStatus: 200,
              });
            }
            // P1087 / P1088 — compatibility retry transport/timeout: restore
            // original when it has meaningful text; never blank fake-success;
            // never 500 solely because retry transport failed when text exists.
            if (
              codexAutoToolRetryInFlight &&
              savedNativeForCodexAutoRetry &&
              savedNativeDataForCodexAutoRetry
            ) {
              codexAutoToolRetryInFlight = false;
              const remainingAfterFetch =
                timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt);
              const isTotalTimeout =
                remainingAfterFetch <= 0 ||
                (fetchErr instanceof ApiError &&
                  fetchErr.upstreamErrorSnippet === "total_request_timeout");
              if (isTotalTimeout && abortSignal?.aborted) {
                throw ApiError.clientAborted();
              }
              if (isTotalTimeout) {
                throw fetchErr instanceof ApiError &&
                  fetchErr.code === "upstream_timeout"
                  ? fetchErr
                  : ApiError.requestTimeout();
              }
              data = savedNativeDataForCodexAutoRetry;
              normalizedData = savedNativeForCodexAutoRetry;
              upstreamReturnedToolCalls =
                responseHasToolCalls(normalizedData);
              const retryFinishReason =
                fetchErr instanceof ApiError
                  ? fetchErr.code === "upstream_timeout"
                    ? "upstream_timeout"
                    : "transport_failure"
                  : "transport_failure";
              log.info("codex_auto_tool_no_call_retry_selected", {
                requestId,
                route,
                providerId: provider.id,
                attemptedModel: attemptModel,
                toolsCount: countTools(
                  (clientBody as { tools?: unknown }).tools
                ),
                originalFinishReason: codexAutoRetryOriginalFinishReason,
                originalHadToolCalls: false,
                retryToolChoice: "required",
                retryToolChoiceBefore: summarizeCodexRetryToolChoice(
                  (clientBody as { tool_choice?: unknown }).tool_choice
                ),
                retryToolChoiceAfter: "required",
                retryProviderFetchStarted: true,
                retryProviderReturnedToolCalls: false,
                retryResultSelectedForResponse: false,
                retryReturnedToolCalls: false,
                retryFinishReason,
                billing_status: "not_billable",
                credits_charged: 0,
              });
              if (
                shouldRejectCodexAutoToolRetryBlankSuccess({
                  upstreamReturnedToolCalls,
                  responseData: normalizedData,
                })
              ) {
                const blankErr = new ApiError({
                  status: 502,
                  message:
                    "Upstream did not return tool_calls after Responses auto→required compatibility retry.",
                  code: TOOL_CALL_NOT_GENERATED_CODE,
                  type: "upstream_error",
                  publicMessage:
                    "模型在 tool_choice=required 兼容重试后仍未返回 tool_calls（空白响应）。请改用已验证支持 tool calling 的模型，或显式指定 tool_choice。",
                  upstreamStatus: 200,
                });
                log.warn("codex_auto_tool_retry_blank_rejected", {
                  requestId,
                  route,
                  providerId: provider.id,
                  attemptedModel: attemptModel,
                  toolsCount: countTools(
                    (clientBody as { tools?: unknown }).tools
                  ),
                  originalFinishReason: codexAutoRetryOriginalFinishReason,
                  originalHadToolCalls: false,
                  retryToolChoice: "required",
                  retryReturnedToolCalls: false,
                  retryFinishReason,
                  retryProviderFetchStarted: true,
                  retryProviderReturnedToolCalls: false,
                  retryResultSelectedForResponse: false,
                  upstreamReturnedToolCalls: false,
                  fakeToolCallGuard: true,
                  billing_status: "not_billable",
                  credits_charged: 0,
                  upstreamStatus: 200,
                  upstreamErrorCode: TOOL_CALL_NOT_GENERATED_CODE,
                });
                throw blankErr;
              }
              break;
            }
            // P1055 — native repair transport/timeout: one shot only, then
            // fall through to existing emulated repair when budget remains.
            if (
              nativeToolRepairInFlight &&
              savedNativeForArbitration &&
              fetchErr instanceof ApiError
            ) {
              nativeToolRepairInFlight = false;
              const remainingAfterFetch =
                timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt);
              const isTotalTimeout =
                remainingAfterFetch <= 0 ||
                fetchErr.upstreamErrorSnippet === "total_request_timeout";
              log.info("auto_tool_native_repair_failed", {
                requestId,
                providerId: provider.id,
                attemptedModel: attemptModel,
                reason: isTotalTimeout
                  ? "total_timeout"
                  : fetchErr.code === "upstream_timeout"
                    ? "upstream_timeout"
                    : "transport_failure",
                freshRemainingTotalMs: Math.max(0, remainingAfterFetch),
                billing_status: "not_billable",
                credits_charged: 0,
              });
              if (isTotalTimeout) {
                throw fetchErr instanceof ApiError &&
                  fetchErr.code === "upstream_timeout"
                  ? fetchErr
                  : ApiError.requestTimeout();
              }
              if (
                canNativeEmulatedRepair(provider.id, attemptModel) &&
                remainingAfterFetch > 0
              ) {
                autoIntentArbitrationAttempted = true;
                autoIntentArbitrationInFlight = true;
                activeToolMode = "emulated_json";
                log.info("auto_tool_intent_repair_triggered", {
                  requestId,
                  route,
                  requestedModel: requestedRaw,
                  attemptedModel: attemptModel,
                  resumeToolRound,
                  toolChoiceKind: toolChoiceKind(
                    (clientBody as { tool_choice?: unknown }).tool_choice
                  ),
                  toolIntentDetected: true,
                  nativeFinishReason: "stop",
                  reason: "native_repair_transport_fallback",
                  billing_status: "not_billable",
                  credits_charged: 0,
                });
                continue;
              }
              restoreNativeAfterArbitrationFailure(
                fetchErr.code === "upstream_timeout"
                  ? "timeout"
                  : "transport_failure"
              );
              break;
            }
            // P1028/P1036 — arbitration transport/timeout must not upgrade a prior
            // native auto text success into provider fallback / 5xx.
            if (
              anyArbitrationInFlight() &&
              savedNativeForArbitration &&
              fetchErr instanceof ApiError
            ) {
              const remainingAfterFetch =
                timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt);
              const isTotalTimeout =
                remainingAfterFetch <= 0 ||
                fetchErr.upstreamErrorSnippet === "total_request_timeout";
              if (isTotalTimeout) {
                throw fetchErr instanceof ApiError &&
                  fetchErr.code === "upstream_timeout"
                  ? fetchErr
                  : ApiError.requestTimeout();
              }
              const isTimeout = fetchErr.code === "upstream_timeout";
              restoreNativeAfterArbitrationFailure(
                isTimeout ? "timeout" : "transport_failure"
              );
              break;
            }
            throw fetchErr;
          }
          logProviderFetchStageTiming(fetchStage, stageStartedAt);

          normalizedData = normalizeToolCallsOnChatCompletion(
            data as unknown as Record<string, unknown>
          );
          upstreamReturnedToolCalls = responseHasToolCalls(normalizedData);

          // P1087 / P1088 — compatibility retry HTTP 200: accept tool_calls if
          // present; otherwise prefer meaningful text; never blank fake-success.
          if (codexAutoToolRetryInFlight) {
            codexAutoToolRetryInFlight = false;
            const retryFinish =
              extractResponseFinishReason(normalizedData) ??
              extractFinishReason(
                normalizedData as unknown as ChatCompletionResponse
              );
            const retryDataSnapshot = normalizedData;
            const retryHadToolCalls = upstreamReturnedToolCalls;
            if (upstreamReturnedToolCalls) {
              log.info("codex_auto_tool_no_call_retry_selected", {
                requestId,
                route,
                providerId: provider.id,
                attemptedModel: attemptModel,
                toolsCount: countTools(
                  (clientBody as { tools?: unknown }).tools
                ),
                originalFinishReason: codexAutoRetryOriginalFinishReason,
                originalHadToolCalls: false,
                retryToolChoice: "required",
                retryToolChoiceBefore: summarizeCodexRetryToolChoice(
                  (clientBody as { tool_choice?: unknown }).tool_choice
                ),
                retryToolChoiceAfter: "required",
                retryProviderFetchStarted: true,
                retryProviderReturnedToolCalls: true,
                retryResultSelectedForResponse: true,
                retryReturnedToolCalls: true,
                retryFinishReason: retryFinish,
                billing_status: "not_billable",
                credits_charged: 0,
              });
              break;
            }

            // Prefer original text when present; otherwise keep retry text if any.
            let selectedRetryResult = false;
            if (
              savedNativeForCodexAutoRetry &&
              savedNativeDataForCodexAutoRetry &&
              codexAutoRetryHasMeaningfulAssistantText(
                savedNativeForCodexAutoRetry
              )
            ) {
              data = savedNativeDataForCodexAutoRetry;
              normalizedData = savedNativeForCodexAutoRetry;
              upstreamReturnedToolCalls =
                responseHasToolCalls(normalizedData);
              selectedRetryResult = false;
            } else if (
              codexAutoRetryHasMeaningfulAssistantText(retryDataSnapshot)
            ) {
              // Keep retry text (already in data/normalizedData).
              selectedRetryResult = true;
            } else if (
              savedNativeForCodexAutoRetry &&
              savedNativeDataForCodexAutoRetry
            ) {
              data = savedNativeDataForCodexAutoRetry;
              normalizedData = savedNativeForCodexAutoRetry;
              upstreamReturnedToolCalls =
                responseHasToolCalls(normalizedData);
              selectedRetryResult = false;
            }

            log.info("codex_auto_tool_no_call_retry_selected", {
              requestId,
              route,
              providerId: provider.id,
              attemptedModel: attemptModel,
              toolsCount: countTools(
                (clientBody as { tools?: unknown }).tools
              ),
              originalFinishReason: codexAutoRetryOriginalFinishReason,
              originalHadToolCalls: false,
              retryToolChoice: "required",
              retryToolChoiceBefore: summarizeCodexRetryToolChoice(
                (clientBody as { tool_choice?: unknown }).tool_choice
              ),
              retryToolChoiceAfter: "required",
              retryProviderFetchStarted: true,
              retryProviderReturnedToolCalls: retryHadToolCalls,
              retryResultSelectedForResponse: selectedRetryResult,
              retryReturnedToolCalls: false,
              retryFinishReason: retryFinish,
              billing_status: "not_billable",
              credits_charged: 0,
            });

            // P1090 — after native required retry still has no tool_calls, one
            // GRSAI JSON tool-call compatibility fetch (protocol adapter only).
            const freshMsForCompat =
              timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt);
            if (
              shouldAttemptGrsaiToolCompatFallback({
                route,
                providerId: provider.id,
                hasTools: hasToolsClient,
                toolsCount: countTools(
                  (clientBody as { tools?: unknown }).tools
                ),
                toolChoice: (clientBody as { tool_choice?: unknown })
                  .tool_choice,
                incomingToolMessageCount,
                codexAutoToolRetryAttempted: true,
                nativeRetryReturnedToolCalls: false,
                nativeRetryHttpOk: true,
                nativeRetryFinishReason: retryFinish,
                alreadyAttempted: grsaiToolCompatFallbackAttempted,
                freshRemainingTotalMs: freshMsForCompat,
                bypassTokfaiToolForce:
                  shouldBypassTokfaiToolForceForTransparentClient({
                    route,
                    transparentGateway: bypassAgentOrchestration,
                    toolChoice: (clientBody as { tool_choice?: unknown })
                      .tool_choice,
                  }),
              })
            ) {
              grsaiToolCompatFallbackAttempted = true;
              grsaiToolCompatFallbackInFlight = true;
              log.info("grsai_tool_compat_fallback_selected", {
                requestId,
                route,
                providerId: provider.id,
                model: attemptModel,
                toolsCount: countTools(
                  (clientBody as { tools?: unknown }).tools
                ),
                fallbackSelected: true,
                fallbackParseSucceeded: false,
                status: 200,
                finishReason: retryFinish,
                billing_status: "not_billable",
                credits_charged: 0,
              });
              continue;
            }

            if (
              shouldRejectCodexAutoToolRetryBlankSuccess({
                upstreamReturnedToolCalls,
                responseData: normalizedData,
              })
            ) {
              const blankErr = new ApiError({
                status: 502,
                message:
                  "Upstream did not return tool_calls after Responses auto→required compatibility retry.",
                code: TOOL_CALL_NOT_GENERATED_CODE,
                type: "upstream_error",
                publicMessage:
                  "模型在 tool_choice=required 兼容重试后仍未返回 tool_calls（空白响应）。请改用已验证支持 tool calling 的模型，或显式指定 tool_choice。",
                upstreamStatus: 200,
              });
              log.warn("codex_auto_tool_retry_blank_rejected", {
                requestId,
                route,
                providerId: provider.id,
                attemptedModel: attemptModel,
                toolsCount: countTools(
                  (clientBody as { tools?: unknown }).tools
                ),
                originalFinishReason: codexAutoRetryOriginalFinishReason,
                originalHadToolCalls: false,
                retryToolChoice: "required",
                retryReturnedToolCalls: false,
                retryFinishReason: retryFinish,
                retryProviderFetchStarted: true,
                retryProviderReturnedToolCalls: false,
                retryResultSelectedForResponse: false,
                upstreamReturnedToolCalls: false,
                fakeToolCallGuard: true,
                billing_status: "not_billable",
                credits_charged: 0,
                upstreamStatus: 200,
                upstreamErrorCode: TOOL_CALL_NOT_GENERATED_CODE,
              });
              throw blankErr;
            }
            break;
          }

          // P1090 — GRSAI JSON tool-call compatibility fallback HTTP 200.
          if (grsaiToolCompatFallbackInFlight) {
            grsaiToolCompatFallbackInFlight = false;
            const compatFinish =
              extractResponseFinishReason(normalizedData) ??
              extractFinishReason(
                normalizedData as unknown as ChatCompletionResponse
              );
            if (upstreamReturnedToolCalls) {
              log.info("grsai_tool_compat_fallback_parse_succeeded", {
                requestId,
                route,
                providerId: provider.id,
                model: attemptModel,
                toolsCount: grsaiToolCompatFallbackToolsCount,
                allowedToolNameHashes: grsaiToolCompatFallbackAllowedHashes,
                fallbackSelected: true,
                fallbackParseSucceeded: true,
                selectedToolHash: grsaiToolCompatFallbackSelectedName
                  ? hashToolNameForLog(grsaiToolCompatFallbackSelectedName)
                  : undefined,
                status: 200,
                finishReason: compatFinish,
                billing_status: "not_billable",
                credits_charged: 0,
              });
              log.info("grsai_tool_compat_fallback_result_selected", {
                requestId,
                route,
                providerId: provider.id,
                model: attemptModel,
                toolsCount: grsaiToolCompatFallbackToolsCount,
                fallbackSelected: true,
                fallbackParseSucceeded: true,
                selectedToolHash: grsaiToolCompatFallbackSelectedName
                  ? hashToolNameForLog(grsaiToolCompatFallbackSelectedName)
                  : undefined,
                status: 200,
                finishReason: "tool_calls",
                billing_status: "not_billable",
                credits_charged: 0,
              });
              break;
            }

            try {
              const parsed = parseGrsaiToolCompatFallbackCompletion({
                data: normalizedData,
                clientTools: (clientBody as { tools?: unknown }).tools,
                toolChoice: (clientBody as { tool_choice?: unknown })
                  .tool_choice,
              });
              normalizedData = applyGrsaiToolCompatFallbackToCompletion(
                normalizedData,
                parsed.intent
              );
              normalizedData =
                normalizeToolCallsOnChatCompletion(normalizedData);
              upstreamReturnedToolCalls = responseHasToolCalls(normalizedData);
              if (!upstreamReturnedToolCalls) {
                throw new Error("P1090: applied intent missing tool_calls");
              }
              log.info("grsai_tool_compat_fallback_parse_succeeded", {
                requestId,
                route,
                providerId: provider.id,
                model: attemptModel,
                toolsCount: grsaiToolCompatFallbackToolsCount,
                allowedToolNameHashes: grsaiToolCompatFallbackAllowedHashes,
                fallbackSelected: true,
                fallbackParseSucceeded: true,
                selectedToolHash: hashToolNameForLog(parsed.selectedToolName),
                argumentsByteLength: parsed.argumentsByteLength,
                status: 200,
                finishReason: compatFinish,
                billing_status: "not_billable",
                credits_charged: 0,
              });
              log.info("grsai_tool_compat_fallback_result_selected", {
                requestId,
                route,
                providerId: provider.id,
                model: attemptModel,
                toolsCount: grsaiToolCompatFallbackToolsCount,
                fallbackSelected: true,
                fallbackParseSucceeded: true,
                selectedToolHash: hashToolNameForLog(parsed.selectedToolName),
                argumentsByteLength: parsed.argumentsByteLength,
                status: 200,
                finishReason: "tool_calls",
                billing_status: "not_billable",
                credits_charged: 0,
              });
              break;
            } catch {
              log.warn("grsai_tool_compat_fallback_parse_failed", {
                requestId,
                route,
                providerId: provider.id,
                model: attemptModel,
                toolsCount: grsaiToolCompatFallbackToolsCount,
                allowedToolNameHashes: grsaiToolCompatFallbackAllowedHashes,
                fallbackSelected: true,
                fallbackParseSucceeded: false,
                selectedToolHash: grsaiToolCompatFallbackSelectedName
                  ? hashToolNameForLog(grsaiToolCompatFallbackSelectedName)
                  : undefined,
                status: 502,
                finishReason: compatFinish,
                billing_status: "not_billable",
                credits_charged: 0,
                upstreamStatus: 200,
                upstreamErrorCode: TOOL_CALL_NOT_GENERATED_CODE,
              });
              throw new ApiError({
                status: 502,
                message:
                  "GRSAI tool-call compatibility fallback did not return a parseable tool call.",
                code: TOOL_CALL_NOT_GENERATED_CODE,
                type: "upstream_error",
                publicMessage:
                  "模型在 tool_choice=required 兼容重试后仍未返回 tool_calls（空白响应）。请改用已验证支持 tool calling 的模型，或显式指定 tool_choice。",
                upstreamStatus: 200,
              });
            }
          }

          // P1055 — native repair HTTP 200: accept tool_calls, else one emulated
          // fallback. Do not open a second native repair.
          if (nativeToolRepairInFlight) {
            nativeToolRepairInFlight = false;
            const finishAfterNativeRepair =
              extractResponseFinishReason(normalizedData) ??
              extractFinishReason(
                normalizedData as unknown as ChatCompletionResponse
              );
            if (upstreamReturnedToolCalls) {
              let nameMismatch = false;
              if (nativeRepairSelection) {
                try {
                  assertNativeForcedToolCallsMatch({
                    data: normalizedData,
                    forcedToolName: nativeRepairSelection.selectedToolName,
                    parallelToolCalls: (
                      clientBody as { parallel_tool_calls?: unknown }
                    ).parallel_tool_calls,
                  });
                } catch {
                  nameMismatch = true;
                }
              }
              if (!nameMismatch) {
                pushBillableUsageComponent("auto_arbitration", {
                  dataUsage: data.usage,
                  requestBody: upstreamBody,
                  responseBody: normalizedData,
                });
                nativeToolRepairSucceeded = true;
                const toolCallCount =
                  ((
                    (
                      (normalizedData.choices as unknown[])?.[0] as
                        | Record<string, unknown>
                        | undefined
                    )?.message as Record<string, unknown> | undefined
                  )?.tool_calls as unknown[] | undefined)?.length ?? 0;
                log.info("auto_tool_native_repair_succeeded", {
                  requestId,
                  selectedToolName: nativeRepairSelection?.selectedToolName,
                  toolCallCount,
                  finishReason: finishAfterNativeRepair,
                  billing_status: "not_billable",
                  credits_charged: 0,
                });
                // Fall through to native tool_calls accept path below.
              } else {
                // Merge repair tokens into native cost; free auto_arbitration slot.
                const repairUsage = resolveChatAttemptUsage({
                  providerId: provider.id,
                  dataUsage: data.usage,
                  requestBody: upstreamBody,
                  responseBody: normalizedData,
                }).usage;
                const nativeComp = billableUsageComponents.find(
                  (c) => c.stage === "native"
                );
                if (nativeComp) {
                  nativeComp.usage = mergeNormalizedUsages([
                    nativeComp.usage,
                    repairUsage,
                  ]);
                }
                log.info("auto_tool_native_repair_failed", {
                  requestId,
                  providerId: provider.id,
                  attemptedModel: attemptModel,
                  reason: "forced_tool_name_mismatch",
                  selectedToolName: nativeRepairSelection?.selectedToolName,
                  freshRemainingTotalMs: Math.max(
                    0,
                    timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt)
                  ),
                  billing_status: "not_billable",
                  credits_charged: 0,
                });
                if (
                  canNativeEmulatedRepair(provider.id, attemptModel) &&
                  timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt) > 0
                ) {
                  autoIntentArbitrationAttempted = true;
                  autoIntentArbitrationInFlight = true;
                  activeToolMode = "emulated_json";
                  log.info("auto_tool_intent_repair_triggered", {
                    requestId,
                    route,
                    requestedModel: requestedRaw,
                    attemptedModel: attemptModel,
                    resumeToolRound,
                    toolChoiceKind: toolChoiceKind(
                      (clientBody as { tool_choice?: unknown }).tool_choice
                    ),
                    toolIntentDetected: true,
                    nativeFinishReason: finishAfterNativeRepair,
                    reason: "native_repair_name_mismatch_fallback",
                    billing_status: "not_billable",
                    credits_charged: 0,
                  });
                  continue;
                }
                if (savedNativeForArbitration) {
                  normalizedData = savedNativeForArbitration;
                  upstreamReturnedToolCalls =
                    responseHasToolCalls(normalizedData);
                }
              }
            } else {
              const repairUsage = resolveChatAttemptUsage({
                providerId: provider.id,
                dataUsage: data.usage,
                requestBody: upstreamBody,
                responseBody: normalizedData,
              }).usage;
              const nativeComp = billableUsageComponents.find(
                (c) => c.stage === "native"
              );
              if (nativeComp) {
                nativeComp.usage = mergeNormalizedUsages([
                  nativeComp.usage,
                  repairUsage,
                ]);
              }
              log.info("auto_tool_native_repair_failed", {
                requestId,
                providerId: provider.id,
                attemptedModel: attemptModel,
                reason: "no_tool_calls",
                selectedToolName: nativeRepairSelection?.selectedToolName,
                finishReason: finishAfterNativeRepair,
                freshRemainingTotalMs: Math.max(
                  0,
                  timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt)
                ),
                billing_status: "not_billable",
                credits_charged: 0,
              });
              if (
                canNativeEmulatedRepair(provider.id, attemptModel) &&
                timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt) > 0
              ) {
                autoIntentArbitrationAttempted = true;
                autoIntentArbitrationInFlight = true;
                activeToolMode = "emulated_json";
                log.info("auto_tool_intent_repair_triggered", {
                  requestId,
                  route,
                  requestedModel: requestedRaw,
                  attemptedModel: attemptModel,
                  resumeToolRound,
                  toolChoiceKind: toolChoiceKind(
                    (clientBody as { tool_choice?: unknown }).tool_choice
                  ),
                  toolIntentDetected: true,
                  nativeFinishReason: finishAfterNativeRepair,
                  reason: "native_repair_no_tool_calls_fallback",
                  billing_status: "not_billable",
                  credits_charged: 0,
                });
                continue;
              }
              if (savedNativeForArbitration) {
                normalizedData = savedNativeForArbitration;
                upstreamReturnedToolCalls =
                  responseHasToolCalls(normalizedData);
              }
            }
          }

          // P1030 — capture arbitration HTTP 200 usage before parse/mutation.
          // Transport/timeout failures never reach here (no forged component).
          if (anyArbitrationInFlight()) {
            pushBillableUsageComponent("auto_arbitration", {
              dataUsage: data.usage,
              requestBody: upstreamBody,
              responseBody: normalizedData,
            });
          }

          const strictToolCallPending =
            !toolsDegradedToChat && isStrictToolCallRequest(clientBody);

          // P1017 — emulated_json: map content → OpenAI tool_calls (or text).
          if (activeToolMode === "emulated_json") {
            if (!upstreamReturnedToolCalls) {
              try {
                const intent = parseToolIntentFromContent({
                  content: extractAssistantContentFromCompletion(normalizedData),
                  clientTools: (clientBody as { tools?: unknown }).tools,
                  toolChoice:
                    (autoIntentArbitrationInFlight && toolIntentDetected) ||
                    continuationArbitrationInFlight
                      ? "required"
                      : (clientBody as { tool_choice?: unknown })
                          .tool_choice,
                  parallelToolCalls: (clientBody as {
                    parallel_tool_calls?: unknown;
                  }).parallel_tool_calls,
                  // P1026 — safe structured parse observability (no raw content).
                  diag: {
                    requestId,
                    providerId: provider.id,
                    attemptModel,
                    log,
                  },
                });
                normalizedData = applyToolIntentToChatCompletion(
                  normalizedData,
                  intent
                );
                normalizedData =
                  normalizeToolCallsOnChatCompletion(normalizedData);
                upstreamReturnedToolCalls = responseHasToolCalls(normalizedData);
                if (anyArbitrationInFlight()) {
                  if (
                    continuationArbitrationInFlight &&
                    upstreamReturnedToolCalls
                  ) {
                    const filtered = filterNovelToolCallsOnCompletion(
                      normalizedData,
                      {
                        completedSignatures: extractCompletedToolSignatures(
                          (clientBody as { messages?: unknown }).messages
                        ),
                        historicalIds: extractHistoricalToolCallIds(
                          (clientBody as { messages?: unknown }).messages
                        ),
                      }
                    );
                    if (!filtered) {
                      restoreNativeAfterArbitrationFailure("duplicate_replay");
                      break;
                    }
                    normalizedData = filtered.data;
                    upstreamReturnedToolCalls = true;
                    logAutoArbitration({
                      arbitrationResult: "tool_calls",
                      toolCallCount: filtered.novelCount,
                      fallbackToOriginalText: false,
                      kind: "continuation",
                    });
                    continuationArbitrationInFlight = false;
                  } else {
                    const toolCallCount = upstreamReturnedToolCalls
                      ? ((
                          (
                            (normalizedData.choices as unknown[])?.[0] as
                              | Record<string, unknown>
                              | undefined
                          )?.message as Record<string, unknown> | undefined
                        )?.tool_calls as unknown[] | undefined)?.length ?? 0
                      : 0;
                    logAutoArbitration({
                      arbitrationResult: upstreamReturnedToolCalls
                        ? "tool_calls"
                        : "assistant_text",
                      toolCallCount,
                      fallbackToOriginalText: false,
                    });
                    autoIntentArbitrationInFlight = false;
                    continuationArbitrationInFlight = false;
                  }
                }
              } catch (parseErr) {
                // P1028/P1036 — arbitration: never repair-retry or 5xx; restore
                // the original native plain-text success.
                if (anyArbitrationInFlight() && savedNativeForArbitration) {
                  restoreNativeAfterArbitrationFailure("invalid");
                  break;
                }
                if (
                  parseErr instanceof ApiError &&
                  !repairAttempted &&
                  isToolIntentRepairableCode(parseErr.code)
                ) {
                  repairAttempted = true;
                  log.warn("tool_intent_repair_retry", {
                    requestId,
                    route,
                    providerId: provider.id,
                    attemptModel,
                    code: parseErr.code,
                    activeToolMode,
                    freshRemainingTotalMs: Math.max(
                      0,
                      timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt)
                    ),
                    billing_status: "not_billable",
                  });
                  continue;
                }
                throw parseErr;
              }
            } else if (anyArbitrationInFlight()) {
              // Emulated upstream already returned native-shaped tool_calls.
              if (continuationArbitrationInFlight) {
                const filtered = filterNovelToolCallsOnCompletion(
                  normalizedData,
                  {
                    completedSignatures: extractCompletedToolSignatures(
                      (clientBody as { messages?: unknown }).messages
                    ),
                    historicalIds: extractHistoricalToolCallIds(
                      (clientBody as { messages?: unknown }).messages
                    ),
                  }
                );
                if (!filtered) {
                  restoreNativeAfterArbitrationFailure("duplicate_replay");
                  break;
                }
                normalizedData = filtered.data;
                upstreamReturnedToolCalls = true;
                logAutoArbitration({
                  arbitrationResult: "tool_calls",
                  toolCallCount: filtered.novelCount,
                  fallbackToOriginalText: false,
                  kind: "continuation",
                });
                continuationArbitrationInFlight = false;
              } else {
                const toolCallCount =
                  ((
                    (
                      (normalizedData.choices as unknown[])?.[0] as
                        | Record<string, unknown>
                        | undefined
                    )?.message as Record<string, unknown> | undefined
                  )?.tool_calls as unknown[] | undefined)?.length ?? 0;
                logAutoArbitration({
                  arbitrationResult: "tool_calls",
                  toolCallCount,
                  fallbackToOriginalText: false,
                });
                autoIntentArbitrationInFlight = false;
              }
            }
            break;
          }

          // P1020 — native: accept message.tool_calls as-is when present.
          // Strict/required with no tool_calls may do ONE controlled
          // emulated_json repair — never fake plain text as success.
          // P1024 — when forcedToolName is set, all tool_call names must match.
          // P1047 — auto with no tool_calls: accept ordinary text (no arb).
          if (activeToolMode === "native") {
            if (upstreamReturnedToolCalls) {
              if (forcedToolName) {
                try {
                  assertNativeForcedToolCallsMatch({
                    data: normalizedData,
                    forcedToolName,
                    parallelToolCalls: (
                      clientBody as { parallel_tool_calls?: unknown }
                    ).parallel_tool_calls,
                  });
                } catch (matchErr) {
                  if (
                    matchErr instanceof ApiError &&
                    !repairAttempted &&
                    !resumeToolRound &&
                    canNativeEmulatedRepair(provider.id, attemptModel)
                  ) {
                    repairAttempted = true;
                    activeToolMode = "emulated_json";
                    log.warn("native_tool_call_emulated_repair", {
                      requestId,
                      route,
                      providerId: provider.id,
                      attemptModel,
                      reason: "forced_tool_name_mismatch",
                      forcedToolName,
                      freshRemainingTotalMs: Math.max(
                        0,
                        timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt)
                      ),
                      billing_status: "not_billable",
                    });
                    continue;
                  }
                  throw matchErr;
                }
              }
              break;
            }
            if (
              strictToolCallPending &&
              !repairAttempted &&
              !resumeToolRound &&
              canNativeEmulatedRepair(provider.id, attemptModel)
            ) {
              repairAttempted = true;
              activeToolMode = "emulated_json";
              log.warn("native_tool_call_emulated_repair", {
                requestId,
                route,
                providerId: provider.id,
                attemptModel,
                reason: "native_no_tool_calls",
                freshRemainingTotalMs: Math.max(
                  0,
                  timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt)
                ),
                billing_status: "not_billable",
              });
              continue;
            }
            if (strictToolCallPending) {
              const guardErr = new ApiError({
                status: 502,
                message:
                  "Upstream did not return tool_calls for a strict tools request.",
                code: TOOL_CALL_NOT_GENERATED_CODE,
                type: "upstream_error",
                publicMessage:
                  "模型未返回 tool_calls。请改用已验证支持 tool calling 的模型，或关闭 require_tool_call。",
                upstreamStatus: 200,
              });
              log.warn("fake_tool_call_guard_triggered", {
                requestId,
                route,
                requestedModel: requestedRaw,
                resolvedModel: requestedModel,
                attemptedModel: attemptModel,
                attemptModel,
                providerId: provider.id,
                hasTools: hasToolsClient,
                toolChoice: toolChoiceSummary(clientBody),
                requireToolCall: clientRequiresToolCall(clientBody),
                strictToolCall: true,
                upstreamReturnedToolCalls: false,
                finishReason:
                  extractResponseFinishReason(normalizedData) ??
                  extractFinishReason(
                    normalizedData as unknown as ChatCompletionResponse
                  ),
                fakeToolCallGuard: true,
                billing_status: "not_billable",
                credits_charged: 0,
                upstreamStatus: 200,
                upstreamErrorCode: TOOL_CALL_NOT_GENERATED_CODE,
              });
              throw guardErr;
            }

            // P1047 — auto/missing: accept valid native text (or tool_calls
            // above) unless P1048 explicit tool execution intent requires
            // exactly one tool-intent repair. Never second-fetch solely
            // because tools[] were present. Strict repair remains above.
            // P1059 / P1061 — transparent paths: one semantic provider round;
            // do not open intent arbitration / native repair Agent rounds.
            const finishForArbitration =
              extractResponseFinishReason(normalizedData) ??
              extractFinishReason(
                normalizedData as unknown as ChatCompletionResponse
              );
            const freshMsForArb = Math.max(
              0,
              timeoutPolicy.totalTimeoutMs - (Date.now() - startedAt)
            );
            const wouldFirstTurnOrchestration =
              !toolsDegradedToChat &&
              !resumeToolRound &&
              canNativeEmulatedRepair(provider.id, attemptModel) &&
              shouldAttemptAutoToolIntentArbitration({
                hasTools: hasToolsClient,
                supportsToolsRequested,
                effectiveToolChoice: effectiveToolChoice(clientBody),
                activeToolMode,
                upstreamReturnedToolCalls,
                finishReason: finishForArbitration,
                autoIntentArbitrationAttempted,
                freshRemainingTotalMs: freshMsForArb,
                resumeToolRound,
                // Use raw detection so transparent bypass can still be logged.
                toolIntentDetected: toolIntentDetection.detected,
              });
            if (bypassAgentOrchestration && wouldFirstTurnOrchestration) {
              if (transparentExplicitModel) {
                noteTransparentOrchestrationBypass(
                  "first_turn_auto_tool_arbitration"
                );
              }
            } else if (wouldFirstTurnOrchestration) {
              // P1030 — capture Native HTTP 200 usage before repair overwrites.
              pushBillableUsageComponent("native", {
                dataUsage: data.usage,
                requestBody: upstreamBody,
                responseBody: normalizedData,
              });
              savedNativeForArbitration = structuredClone(normalizedData);

              // P1055 — prefer one native tool_choice repair before emulated_json.
              const clientChoiceRaw = (clientBody as { tool_choice?: unknown })
                .tool_choice;
              const clientToolChoiceIsAutoOrMissing =
                clientChoiceRaw === undefined ||
                clientChoiceRaw === null ||
                clientChoiceRaw === "auto";
              if (
                shouldAttemptNativeToolRepair({
                  hasTools: hasToolsClient,
                  supportsToolsRequested,
                  effectiveToolChoice: effectiveToolChoice(clientBody),
                  activeToolMode,
                  providerSupportsNativeTools: true,
                  upstreamReturnedToolCalls,
                  finishReason: finishForArbitration,
                  explicitToolExecutionIntent: toolIntentDetected,
                  nativeToolRepairAttempted,
                  resumeToolRound,
                  freshRemainingTotalMs: freshMsForArb,
                  clientToolChoiceIsAutoOrMissing,
                })
              ) {
                const selection = selectNativeRepairTool({
                  messages: (clientBody as { messages?: unknown }).messages,
                  tools: (clientBody as { tools?: unknown }).tools,
                  matchedToolNames: toolIntentDetection.matchedToolNames,
                  providerId: provider.id,
                });
                if (selection) {
                  nativeToolRepairAttempted = true;
                  nativeToolRepairInFlight = true;
                  nativeRepairSelection = selection;
                  log.info("auto_tool_native_repair_attempted", {
                    requestId,
                    providerId: provider.id,
                    attemptedModel: attemptModel,
                    requiredCapabilities: selection.requiredCapabilities,
                    selectedCapability: selection.selectedCapability,
                    selectedToolName: selection.selectedToolName,
                    toolChoiceStrategy: selection.toolChoiceStrategy,
                    freshRemainingTotalMs: freshMsForArb,
                    billing_status: "not_billable",
                    credits_charged: 0,
                  });
                  continue;
                }
              }

              // Compatibility fallback: existing P1048 emulated_json repair.
              autoIntentArbitrationAttempted = true;
              autoIntentArbitrationInFlight = true;
              activeToolMode = "emulated_json";
              log.info("auto_tool_intent_repair_triggered", {
                requestId,
                route,
                requestedModel: requestedRaw,
                attemptedModel: attemptModel,
                resumeToolRound,
                toolChoiceKind: toolChoiceKind(
                  (clientBody as { tool_choice?: unknown }).tool_choice
                ),
                toolIntentDetected: true,
                nativeFinishReason: finishForArbitration,
                billing_status: "not_billable",
                credits_charged: 0,
              });
              continue;
            }

            // P1049 — resume incomplete multi-step tool task (capability gap).
            const nativeAssistantTextForGap = (() => {
              const choices = normalizedData.choices;
              if (!Array.isArray(choices) || !choices[0]) return null;
              const first = choices[0] as Record<string, unknown>;
              const message =
                first.message &&
                typeof first.message === "object" &&
                !Array.isArray(first.message)
                  ? (first.message as Record<string, unknown>)
                  : null;
              const content = message?.content;
              return typeof content === "string" ? content : null;
            })();
            // P1059 / P1061 — capability-gap probe uses raw intent for bypass
            // logging; transparent paths never open a continuation Agent round.
            const incompleteTask = shouldContinueIncompleteToolTask({
              resumeToolRound,
              explicitExecutionIntent: toolIntentDetection.detected,
              upstreamReturnedToolCalls,
              finishReason: finishForArbitration,
              continuationAlreadyAttempted: continuationArbitrationAttempted,
              freshRemainingTotalMs: freshMsForArb,
              unmatchedToolCallIdCount,
              duplicateToolResultCount,
              orderViolationCount,
              upstreamHttpOk: true,
              messages: (clientBody as { messages?: unknown }).messages,
              tools: (clientBody as { tools?: unknown }).tools,
              nativeAssistantText: nativeAssistantTextForGap,
            });
            const wouldResumeContinuation =
              !toolsDegradedToChat &&
              resumeToolRound &&
              canNativeEmulatedRepair(provider.id, attemptModel) &&
              incompleteTask.shouldContinue &&
              shouldAttemptResumeToolContinuationArbitration({
                hasTools: hasToolsClient,
                supportsToolsRequested,
                effectiveToolChoice: effectiveToolChoice(clientBody),
                activeToolMode,
                upstreamReturnedToolCalls,
                finishReason: finishForArbitration,
                resumeToolRound,
                unmatchedToolCallIdCount,
                duplicateToolResultCount,
                orderViolationCount,
                continuationArbitrationAttempted,
                autoIntentArbitrationAttempted,
                freshRemainingTotalMs: freshMsForArb,
                upstreamHttpOk: true,
                incompleteToolTask: true,
              });
            if (bypassAgentOrchestration && wouldResumeContinuation) {
              if (transparentExplicitModel) {
                noteTransparentOrchestrationBypass(
                  "incomplete_task_continuation_arbitration"
                );
              }
            } else if (wouldResumeContinuation) {
              pushBillableUsageComponent("native", {
                dataUsage: data.usage,
                requestBody: upstreamBody,
                responseBody: normalizedData,
              });
              continuationArbitrationAttempted = true;
              continuationArbitrationInFlight = true;
              // Shared cap: first-turn AUTO also blocked for this request.
              autoIntentArbitrationAttempted = true;
              savedNativeForArbitration = structuredClone(normalizedData);
              activeToolMode = "emulated_json";
              log.info("incomplete_tool_task_continuation_triggered", {
                requestId,
                route,
                resumeToolRound: true,
                requiredCapabilities: incompleteTask.requiredCapabilities,
                completedCapabilities: incompleteTask.completedCapabilities,
                remainingCapabilities: incompleteTask.remainingCapabilities,
                attemptedModel: attemptModel,
                nativeFinishReason: finishForArbitration,
                billing_status: "not_billable",
                credits_charged: 0,
              });
              continue;
            }

            // P1087 — /v1/responses tools+auto, first turn stop/no tool_calls:
            // one compatibility retry with Chat Completions tool_choice=required.
            // Transparent gateway skips P1055 Agent repair; this bridge fills that gap
            // without executing tools or inventing function_call.
            // P1109 — transparent Codex/Cursor auto: do NOT force a second fetch.
            const clientToolChoiceForForce = (
              clientBody as { tool_choice?: unknown }
            ).tool_choice;
            const transparentNoToolForce =
              shouldBypassTokfaiToolForceForTransparentClient({
                route,
                transparentGateway: bypassAgentOrchestration,
                toolChoice: clientToolChoiceForForce,
              });
            const codexRetryGateBase = {
              route,
              hasTools: hasToolsClient,
              toolsCount: countTools(
                (clientBody as { tools?: unknown }).tools
              ),
              toolChoice: clientToolChoiceForForce,
              incomingToolMessageCount,
              upstreamHttpOk: true as const,
              upstreamReturnedToolCalls,
              finishReason: finishForArbitration,
              alreadyAttempted: codexAutoToolRetryAttempted,
              freshRemainingTotalMs: freshMsForArb,
              activeToolMode,
            };
            if (
              shouldAttemptCodexAutoToolNoCallRetry({
                ...codexRetryGateBase,
                bypassTokfaiToolForce: transparentNoToolForce,
              })
            ) {
              codexAutoToolRetryAttempted = true;
              codexAutoToolRetryInFlight = true;
              savedNativeForCodexAutoRetry = structuredClone(normalizedData);
              savedNativeDataForCodexAutoRetry = data;
              codexAutoRetryOriginalFinishReason =
                finishForArbitration ?? "stop";
              continue;
            }
            if (
              transparentNoToolForce &&
              shouldAttemptCodexAutoToolNoCallRetry({
                ...codexRetryGateBase,
                bypassTokfaiToolForce: false,
              })
            ) {
              log.info("transparent_tool_force_bypassed", {
                requestId,
                route,
                reason: TRANSPARENT_TOOL_FORCE_BYPASS_REASON,
                requestedModel: requestedRaw,
                resolvedModel: attemptModel,
                toolsCount: codexRetryGateBase.toolsCount,
                toolChoice: summarizeCodexRetryToolChoice(
                  clientToolChoiceForForce
                ),
                finishReason: finishForArbitration,
                upstreamReturnedToolCalls,
                retrySkipped: true,
                compatFallbackSkipped: true,
                billing_status: "not_billable",
                credits_charged: 0,
              });
            }

            // tool_choice=auto: plain text is allowed; preserve user semantics.
            break;
          }

          break;
        }

        // Final reported mode is whatever produced the accepted response.
        const reportedToolMode = activeToolMode;

        await recordModelSuccess(attemptModel);
        await recordProviderModelSuccess(provider.id, attemptModel);
        recordProviderHealthSuccess(provider.id, {
          requestId,
          route,
          attemptModel,
        });
        if (providerIndex > 0 || providerFallbackActive) {
          log.info("fallback_provider_success", {
            requestId,
            route,
            requestedModel,
            attemptModel,
            providerId: provider.id,
            providerIndex,
            billing_status: "not_billable",
          });
          // Legacy alias kept for existing ops greps.
          log.info("fallback_provider_succeeded", {
            requestId,
            route,
            requestedModel,
            attemptModel,
            providerId: provider.id,
            providerIndex,
            billing_status: "not_billable",
          });
        }

        const strictToolCall =
          !toolsDegradedToChat && isStrictToolCallRequest(clientBody);
        const requireToolCall = clientRequiresToolCall(clientBody);
        const finishReasonRaw =
          extractResponseFinishReason(normalizedData) ??
          extractFinishReason(normalizedData as unknown as ChatCompletionResponse);

        // P971 — safety net: never bill strict without tool_calls.
        // Emulated path already enforced required/forced via parser.
        if (
          reportedToolMode !== "emulated_json" &&
          strictToolCall &&
          !upstreamReturnedToolCalls
        ) {
          const guardErr = new ApiError({
            status: 502,
            message:
              "Upstream did not return tool_calls for a strict tools request.",
            code: TOOL_CALL_NOT_GENERATED_CODE,
            type: "upstream_error",
            publicMessage:
              "模型未返回 tool_calls。请改用已验证支持 tool calling 的模型，或关闭 require_tool_call。",
            upstreamStatus: 200,
          });
          log.warn("fake_tool_call_guard_triggered", {
            requestId,
            route,
            requestedModel: requestedRaw,
            resolvedModel: requestedModel,
            attemptedModel: attemptModel,
            attemptModel,
            providerId: provider.id,
            hasTools: hasToolsClient,
            toolChoice: toolChoiceSummary(clientBody),
            requireToolCall,
            strictToolCall: true,
            upstreamReturnedToolCalls: false,
            finishReason: finishReasonRaw,
            fakeToolCallGuard: true,
            billing_status: "not_billable",
            credits_charged: 0,
            upstreamStatus: 200,
            upstreamErrorCode: TOOL_CALL_NOT_GENERATED_CODE,
          });
          throw guardErr;
        }

        // Log-compat timeout snapshot (post-success); use last fresh budget.
        const perAttemptTimeoutMs = Math.min(
          timeoutPolicy.upstreamTimeoutMs,
          lastFreshRemainingTotalMs
        );

        // Consumer-facing resolved id = Tokfai catalog/alias (e.g. gpt-5-pro).
        // Bill by the concrete attempt that served the request (never alias floor price).
        const resolvedModel = requestedModel;
        const billableModel = attemptModel;

        // P1030 — single-component path keeps pre-change math; multi-component
        // (native + auto_arbitration) prices each stage then sums once.
        const finalUsageResolved = resolveChatAttemptUsage({
          providerId: provider.id,
          dataUsage: data.usage,
          requestBody: upstreamBody,
          responseBody: normalizedData,
        });

        let usage: NormalizedChatUsage;
        let clientFacingUsage: NormalizedChatUsage;
        let creditsCharged: number;

        if (billableUsageComponents.length === 0) {
          usage = finalUsageResolved.usage;
          clientFacingUsage = usage;
          if (finalUsageResolved.estimated) {
            log.warn("chat_usage_estimated", {
              requestId,
              route,
              providerId: provider.id,
              attemptedModel: attemptModel,
              usageSource: "estimated",
              estimationAlgorithm: CHAT_USAGE_ESTIMATION_ALGORITHM,
              upstreamPromptTokens: finalUsageResolved.upstreamUsage.promptTokens,
              upstreamCompletionTokens:
                finalUsageResolved.upstreamUsage.completionTokens,
              upstreamTotalTokens: finalUsageResolved.upstreamUsage.totalTokens,
              estimatedPromptTokens: usage.promptTokens,
              estimatedCompletionTokens: usage.completionTokens,
              estimatedTotalTokens: usage.totalTokens,
            });
          }
          creditsCharged = unlimited
            ? 0
            : await calculateCreditsCharged(
                billableModel,
                usage,
                caller.tenantId
              );
        } else {
          usage = mergeNormalizedUsages(
            billableUsageComponents.map((c) => c.usage)
          );
          // Public usage follows the accepted response body (native on restore,
          // arbitration / P1055 native-repair on accepted second pass) — not
          // the internal cost sum.
          if (nativeToolRepairSucceeded) {
            const repairComp = billableUsageComponents.find(
              (c) => c.stage === "auto_arbitration"
            );
            clientFacingUsage = repairComp
              ? cloneNormalizedUsage(repairComp.usage)
              : finalUsageResolved.usage;
          } else if (activeToolMode === "native") {
            const nativeComp = billableUsageComponents.find(
              (c) => c.stage === "native"
            );
            clientFacingUsage = nativeComp
              ? cloneNormalizedUsage(nativeComp.usage)
              : finalUsageResolved.usage;
          } else {
            const arbComp = billableUsageComponents.find(
              (c) => c.stage === "auto_arbitration"
            );
            clientFacingUsage = arbComp
              ? cloneNormalizedUsage(arbComp.usage)
              : finalUsageResolved.usage;
          }
          if (unlimited) {
            creditsCharged = 0;
          } else {
            let creditsSum = 0;
            for (const component of billableUsageComponents) {
              creditsSum += await calculateCreditsCharged(
                component.billableModel,
                component.usage,
                caller.tenantId
              );
            }
            creditsCharged = roundCreditAmount(creditsSum);
          }
        }

        const autoNoToolCall =
          toolsDegradedToChat ||
          (hasToolsClient && !strictToolCall && !upstreamReturnedToolCalls);

        // P974 — never forge tool_calls after auto degrade to ordinary chat.
        let responseData = normalizedData;
        if (toolsDegradedToChat && upstreamReturnedToolCalls) {
          responseData = {
            ...normalizedData,
            choices: (Array.isArray(normalizedData.choices)
              ? normalizedData.choices
              : []
            ).map((choice, index) => {
              if (!choice || typeof choice !== "object" || Array.isArray(choice)) {
                return choice;
              }
              const row = { ...(choice as Record<string, unknown>) };
              const message =
                row.message &&
                typeof row.message === "object" &&
                !Array.isArray(row.message)
                  ? { ...(row.message as Record<string, unknown>) }
                  : null;
              if (message) {
                delete message.tool_calls;
                row.message = message;
              }
              if (index === 0 && row.finish_reason === "tool_calls") {
                row.finish_reason = "stop";
              }
              return row;
            }),
          };
        }

        // P1031 — clamp client-visible tool_call ids to ASCII <=64 before wire.
        responseData = ensureClientSafeToolCallIdsOnCompletion(responseData);
        if (hasToolsClient) {
          const toolMeta = extractResponseToolCallMeta(responseData);
          log.info("cursor_tool_response_generated", {
            requestId,
            route,
            mode: reportedToolMode,
            stream: clientStream,
            toolCallCount: toolMeta.toolCallCount,
            toolNames: toolMeta.toolNames.slice(0, 32),
            toolCallIdLengths: toolMeta.toolCallIdLengths.slice(0, 32),
            argumentsLengths: toolMeta.argumentsLengths.slice(0, 32),
            contentIsNull: toolMeta.contentIsNull,
            finishReason: toolMeta.finishReason,
            billing_status:
              unlimited || creditsCharged <= 0 ? "not_billable" : "charged",
            credits_charged: creditsCharged,
          });
        }

        const latencyMs = Date.now() - startedAt;
        const triedModels = attempts.slice(0, attemptIndex + 1);
        const routing = buildSuccessRoutingEvidence({
          requestId,
          requestedRaw,
          canonicalId: requestedModel,
          isAlias,
          resolvedModel,
          attemptedModels: triedModels.length > 0 ? triedModels : [attemptModel],
          fallbackAttempts: attemptIndex + 1,
          latencyMs,
          creditsCharged,
          billingStatus: unlimited || creditsCharged <= 0 ? "not_billable" : "charged",
        });

        // Wire-facing normalize only (other/unknown → stop). Usage below
        // still records the upstream finish_reason from responseData.
        const response = normalizeOpenAiFinishReasonOnChatCompletion(
          {
          ...responseData,
          // Upstream may omit or send empty object; OpenAI clients require this.
          object: "chat.completion",
          model: resolvedModel,
          credits_charged: creditsCharged,
          request_id: requestId,
          // Always present for Agent/OpenAI clients (does not change debit math).
          // P1030 — public usage follows accepted completion; debit/log use
          // aggregated `usage` when native + arbitration both succeeded.
          usage: {
            prompt_tokens: clientFacingUsage.promptTokens ?? 0,
            completion_tokens: clientFacingUsage.completionTokens ?? 0,
            total_tokens:
              clientFacingUsage.totalTokens ??
              (clientFacingUsage.promptTokens ?? 0) +
                (clientFacingUsage.completionTokens ?? 0),
          },
          tokfai: mergeTokfaiRouting(
            {
              ...(upstreamId ? { upstream_request_id: upstreamId } : {}),
              ...(viaStreamFallback
                ? { upstream_stream_fallback: true }
                : {}),
              ...(autoNoToolCall ? { auto_no_tool_call: true } : {}),
              ...(hasToolsClient
                ? {
                    has_tools: true,
                    supports_tools_requested: supportsToolsRequested,
                    tools_fallback_applied: toolsFallbackApplied,
                    strict_tool_call: strictToolCall,
                    tool_calling_mode: reportedToolMode,
                    upstream_returned_tool_calls: toolsDegradedToChat
                      ? false
                      : upstreamReturnedToolCalls,
                    ...(toolsDegradedToChat
                      ? { tools_degraded_to_chat: true }
                      : {}),
                  }
                : {}),
            },
            routing,
            {
              clientRoute: route,
              upstreamRoute: provider.chatPath ?? null,
            }
          ),
        },
          { route }
        );

        // P1080 — provider succeeded but client already cancelled: never debit.
        if (abortSignal?.aborted) {
          log.info("client_cancel_after_provider_pending", {
            requestId,
            route,
            providerId: provider.id,
            attemptModel,
            billing_status: "not_billable",
            credits_charged: 0,
          });
          const cancelErr = ApiError.clientAborted();
          const cancelRouting = await logChatFailure({
            caller,
            requestId,
            requestedModel,
            requestedRaw,
            isAlias,
            attemptedModels: triedModels.length > 0 ? triedModels : [attemptModel],
            startedAt,
            err: cancelErr,
            route,
            providerId: provider.id,
            timeoutMs: perAttemptTimeoutMs,
          });
          return failureResult(
            cancelErr,
            requestId,
            requestedModel,
            cancelRouting
          );
        }

        await recordSuccessfulUsageAndDebit(
          {
            user_id: caller.userId,
            api_key_id: caller.apiKeyId,
            tenant_id: caller.tenantId,
            model: billableModel,
            status: "succeeded",
            prompt_tokens: usage.promptTokens,
            completion_tokens: usage.completionTokens,
            total_tokens: usage.totalTokens,
            credits_charged: creditsCharged,
            request_id: requestId,
            upstream_id: upstreamId,
            error_code: null,
            error_message: null,
            latency_ms: Date.now() - startedAt,
            billable: true,
            finish_reason: extractFinishReason(
              responseData as unknown as ChatCompletionResponse
            ),
            upstream_status: null,
            upstream_error_code: null,
            safety_reason: isAlias ? requestedModel : null,
          },
          {
            idempotencyKey,
            endpoint: route,
            responseSnapshot: response,
          }
        );

        const finishReason = extractFinishReason(
          responseData as unknown as ChatCompletionResponse
        );
        log.info("chat_completion_succeeded", {
          ...routingEvidenceToLogFields(routing, {
            route,
            status: 200,
            attemptedModel: attemptModel,
            providerId: provider.id,
            providerLabel: provider.id,
            upstreamStatus: 200,
            upstreamErrorCode: null,
          }),
          code: "succeeded",
          message: "Chat completion succeeded.",
          attemptModel,
          attemptIndex,
          providerIndex,
          supportsTools: modelSupportsTools(attemptModel),
          hasTools: hasToolsClient,
          toolChoice: toolChoiceSummary(clientBody),
          requireToolCall,
          strictToolCall,
          upstreamReturnedToolCalls: toolsDegradedToChat
            ? false
            : upstreamReturnedToolCalls,
          finishReason,
          finish_reason: finishReason,
          fakeToolCallGuard: false,
          autoNoToolCall,
          bodyKeys: chatBodyKeysForLog(clientBody),
          timeoutMs: perAttemptTimeoutMs,
          viaStreamFallback,
          userId: caller.userId,
          apiKeyIdMasked: caller.apiKeyId
            ? `${String(caller.apiKeyId).slice(0, 8)}…`
            : null,
        });

        {
          const routeAudit = resolveUsageRouteAudit({
            clientRoute: route,
            upstreamRoute: provider.chatPath ?? null,
          });
          const routeLog = usageRouteAuditLogFields(routeAudit);
          logCommercialRequestTrace({
            phase: "success",
            requestId,
            route,
            ...routeLog,
            userId: caller.userId,
            apiKeyId: caller.apiKeyId,
            model: resolvedModel,
            status: "succeeded",
            creditsCharged,
          });
        }

        if (autoProTransparentCarrier) {
          const toolMeta = extractResponseToolCallMeta(responseData);
          log.info("auto_pro_transparent_carrier_completed", {
            requestId,
            route,
            requestedModel: requestedRaw,
            resolvedModel: requestedModel,
            attemptedModel: attemptModel,
            providerAttemptCount: autoProProviderAttemptCount,
            toolCallCount: toolMeta.toolCallCount,
            finishReason,
            autoProTransparentCarrier: true,
            billing_status:
              unlimited || creditsCharged <= 0 ? "not_billable" : "charged",
            credits_charged: creditsCharged,
          });
        }

        if (sameProviderTransportRetried) {
          log.info("upstream_retry_success", {
            requestId,
            route,
            requestedModel,
            resolvedModel: resolvedModel,
            attemptModel,
            providerId: provider.id,
            latencyMs: Date.now() - attemptStartedAt,
            billing_status:
              unlimited || creditsCharged <= 0 ? "not_billable" : "charged",
            credits_charged: creditsCharged,
          });
        }

        if (isAlias && attemptIndex > 0) {
          log.info("fallback_model_succeeded", {
            requestId,
            route,
            requestedModel,
            resolvedModel: resolvedModel,
            attemptModel,
            attemptIndex,
            providerId: provider.id,
            billing_status:
              unlimited || creditsCharged <= 0 ? "not_billable" : "charged",
            credits_charged: creditsCharged,
          });
        }

        return {
          ok: true,
          response,
          creditsCharged,
          resolvedModel,
          requestedModel,
          requestId,
        };
      } catch (err) {
        if (!(err instanceof ApiError)) {
          throw err;
        }

        lastError = err;
        const attemptLatencyMs = Date.now() - attemptStartedAt;
        const isTimeout = err.code === "upstream_timeout";
        const attemptTimeoutMs = clientStream
          ? Math.min(timeoutPolicy.idleTimeoutMs, remainingTotalMs)
          : Math.min(timeoutPolicy.upstreamTimeoutMs, remainingTotalMs);

        // P1100 — structured transport attempt (safe fields only).
        transportAttemptsObserved += 1;
        const transportRetryable = isTransportRetryEligible(err);
        log.info("provider_transport_attempt", {
          requestId,
          route,
          providerId: provider.id,
          attemptedModel: attemptModel,
          transportAttemptIndex: transportAttemptsObserved - 1,
          hasHttpResponse:
            err.hasHttpResponse === true || err.upstreamStatus != null,
          upstreamStatus: err.upstreamStatus ?? null,
          errorCode: err.code ?? null,
          transportErrorClass: err.transportErrorClass ?? null,
          latencyMs: attemptLatencyMs,
          retryable: transportRetryable,
          billable: false,
          selectedForResponse: false,
          retryReason: transportRetryable ? transportRetryReason(err) : null,
          billing_status: "not_billable",
          credits_charged: 0,
        });

        if (isTimeout) {
          await recordProviderModelTimeout(provider.id, attemptModel);
        }

        // Client abort must never be remapped to provider failure / fallback.
        if (err.code === "client_aborted" || abortSignal?.aborted) {
          const clientErr =
            err.code === "client_aborted" ? err : ApiError.clientAborted();
          log.info("client_aborted_no_retry", {
            requestId,
            route,
            requestedModel,
            resolvedModel: requestedModel,
            attemptModel,
            providerId: provider.id,
            code: clientErr.code,
            status: clientErr.status,
            latencyMs: attemptLatencyMs,
            billing_status: "not_billable",
            credits_charged: 0,
          });
          const routing = await logChatFailure({
            caller,
            requestId,
            requestedModel,
            requestedRaw,
            isAlias,
            attemptedModels: attempts,
            startedAt,
            err: clientErr,
            route,
            providerId: provider.id,
            timeoutMs: attemptTimeoutMs,
          });
          return failureResultWithSuggestions(
            clientErr,
            requestId,
            requestedModel,
            {
              routing,
              suggestSwitchModel: false,
            }
          );
        }

        // P8/P9 — provider health (never for client_aborted / invalid_token / 4xx).
        if (isProviderHealthFailureEligible(err)) {
          recordProviderHealthFailure(provider.id, err, {
            requestId,
            route,
            attemptModel,
          });
        } else if (isUpstreamInvalidRequest(err)) {
          log.info("upstream_invalid_request_not_health", {
            requestId,
            route,
            providerId: provider.id,
            attemptModel,
            status: err.status,
            code: err.code ?? null,
            upstreamStatus: err.upstreamStatus ?? null,
            billing_status: "not_billable",
          });
        }
        if (providerIndex > 0) {
          log.warn("fallback_provider_failed", {
            requestId,
            route,
            requestedModel,
            attemptModel,
            providerId: provider.id,
            providerIndex,
            status: err.status,
            code: err.code ?? "failed",
            upstreamStatus: err.upstreamStatus ?? null,
            billing_status: "not_billable",
          });
        }

        const invalidRequest = isUpstreamInvalidRequest(err);
        if (invalidRequest) {
          log.info("upstream_invalid_request_no_retry", {
            requestId,
            route,
            providerId: provider.id,
            attemptModel,
            status: err.status,
            code: err.code ?? null,
            upstreamStatus: err.upstreamStatus ?? null,
            billing_status: "not_billable",
          });
        }

        const hasNextProviderSlot = providerIndex < providerAttempts.length - 1;
        const nextProvider = hasNextProviderSlot
          ? providerAttempts[providerIndex + 1]!
          : null;
        const nextSupportsOriginalBody =
          nextProvider != null &&
          getProviderCapabilityProfile(nextProvider.id).supportsOriginalBody ===
            true;
        // P9 — 400 invalid_request: no fallback unless allow_fallback + next
        // provider can accept the original body.
        const canFallbackInvalidRequest =
          invalidRequest && allowFallback && nextSupportsOriginalBody;
        const hasNextProvider =
          hasNextProviderSlot &&
          (canFallbackInvalidRequest ||
            (!invalidRequest && isChatFallbackEligible(err)));

        if (hasNextProvider) {
          const next = nextProvider!;
          providerFallbackActive = true;
          log.info("fallback_provider_selected", {
            requestId,
            route,
            requestedModel,
            attemptModel,
            fromProviderId: provider.id,
            toProviderId: next.id,
            status: err.status,
            code: err.code ?? "failed",
            billing_status: "not_billable",
          });
          if (isTimeout) {
            logProviderTimeoutStats({
              requestId,
              route,
              requestedModel,
              resolvedModel: requestedModel,
              providerId: provider.id,
              upstreamStatus: err.upstreamStatus ?? 504,
              upstreamErrorCode: err.code ?? "upstream_timeout",
              latencyMs: attemptLatencyMs,
              timeoutMs: attemptTimeoutMs,
              billing_status: "not_billable",
              fallbackSkippedReason: null,
              nextProviderId: next.id,
            });
          }
          log.warn("chat_provider_fallback_attempt", {
            requestId,
            route,
            requestedModel,
            resolvedModel: requestedModel,
            attemptModel,
            attemptIndex,
            providerId: provider.id,
            providerIndex,
            nextProviderId: next.id,
            status: err.status,
            code: err.code ?? "failed",
            upstreamStatus: err.upstreamStatus,
            upstreamErrorCode: err.code ?? null,
            upstreamErrorMessage: err.upstreamErrorSnippet,
            transportErrorClass: err.transportErrorClass ?? null,
            hasHttpResponse:
              err.hasHttpResponse === true || err.upstreamStatus != null,
            latencyMs: attemptLatencyMs,
            timeoutMs: attemptTimeoutMs,
            billing_status: "not_billable",
            credits_charged: 0,
          });
          continue;
        }

        // P7 / P1100 — one same-provider retry for timeout / network / 502/503/504.
        const canSameProviderTransportRetry =
          env.TOKFAI_UPSTREAM_TRANSPORT_SAME_PROVIDER_RETRY &&
          !sameProviderTransportRetried &&
          isSameProviderUpstreamRetryEligible(err) &&
          !abortSignal?.aborted;

        if (canSameProviderTransportRetry) {
          sameProviderTransportRetried = true;
          if (
            err.code === "upstream_timeout" &&
            (clientStream ||
              timeoutPolicy.reason.includes("first_token") ||
              timeoutPolicy.reason.includes("stream"))
          ) {
            log.warn("stream_first_token_timeout", {
              requestId,
              route,
              requestedModel,
              resolvedModel: requestedModel,
              attemptModel,
              providerId: provider.id,
              latencyMs: attemptLatencyMs,
              timeoutMs: attemptTimeoutMs,
              streamFirstTokenTimeoutMs:
                timeoutPolicy.streamFirstTokenTimeoutMs,
              status: err.status,
              code: err.code,
              billing_status: "not_billable",
            });
          }
          log.warn("upstream_retry_start", {
            requestId,
            route,
            requestedModel,
            resolvedModel: requestedModel,
            attemptModel,
            attemptIndex,
            providerId: provider.id,
            providerIndex,
            status: err.status,
            code: err.code ?? "failed",
            upstreamStatus: err.upstreamStatus,
            upstreamErrorCode: err.code ?? null,
            transportErrorClass: err.transportErrorClass ?? null,
            hasHttpResponse:
              err.hasHttpResponse === true || err.upstreamStatus != null,
            retryReason: transportRetryReason(err),
            sameProviderTransportRetry: true,
            latencyMs: attemptLatencyMs,
            timeoutMs: attemptTimeoutMs,
            billing_status: "not_billable",
            credits_charged: 0,
          });
          // for-loop will ++ then we -= so the same provider is retried once.
          providerIndex -= 1;
          continue;
        }

        // No second provider (or error not eligible) — do not pretend fallback ran.
        const fallbackSkippedReason = !isChatFallbackEligible(err)
          ? "error_not_fallback_eligible"
          : !isChatSecondaryProviderConfigured() || providerAttempts.length <= 1
            ? "no_secondary_provider"
            : "providers_exhausted";

        log.info("fallback_skipped_reason", {
          requestId,
          route,
          requestedModel,
          attemptModel,
          providerId: provider.id,
          status: err.status,
          code: err.code ?? "failed",
          upstreamStatus: err.upstreamStatus ?? null,
          fallbackSkippedReason,
          billing_status: "not_billable",
        });

        if (
          fallbackSkippedReason === "no_secondary_provider" &&
          isChatFallbackEligible(err)
        ) {
          logFallbackUnavailableOnce({
            requestId,
            route,
            requestedModel,
            attemptModel,
            providerId: provider.id,
            reason: "no_secondary_provider",
            status: err.status,
            code: err.code ?? "failed",
            message: NO_FALLBACK_PROVIDER_TIMEOUT_PUBLIC_MESSAGE,
          });
        }

        if (isTimeout) {
          logProviderTimeoutStats({
            requestId,
            route,
            requestedModel,
            resolvedModel: requestedModel,
            providerId: provider.id,
            upstreamStatus: err.upstreamStatus ?? 504,
            upstreamErrorCode: err.code ?? "upstream_timeout",
            latencyMs: attemptLatencyMs,
            timeoutMs: attemptTimeoutMs,
            billing_status: "not_billable",
            fallbackSkippedReason,
          });
        }

        log.warn("chat_provider_fallback_unavailable", {
          requestId,
          route,
          requestedModel,
          resolvedModel: requestedModel,
          attemptModel,
          attemptIndex,
          providerId: provider.id,
          providerIndex,
          providerCount: providerAttempts.length,
          fallback_skipped_reason: fallbackSkippedReason,
          fallbackSkippedReason,
          status: err.status,
          code: err.code ?? "failed",
          upstreamStatus: err.upstreamStatus,
          upstreamErrorCode: err.code ?? null,
          upstreamErrorMessage: err.upstreamErrorSnippet,
          transportErrorClass: err.transportErrorClass ?? null,
          hasHttpResponse:
            err.hasHttpResponse === true || err.upstreamStatus != null,
          sameProviderTransportRetry: sameProviderTransportRetried,
          latencyMs: attemptLatencyMs,
          timeoutMs: attemptTimeoutMs,
          billing_status: "not_billable",
        });

        modelAttemptFailed = true;

        if (isAlias && isChatFallbackEligible(err)) {
          await recordModelFailure(attemptModel, err.code);
        }

        const hasNextModel =
          isAlias &&
          attemptIndex < attempts.length - 1 &&
          isChatFallbackEligible(err);

        if (hasNextModel) {
          const nextModel = attempts[attemptIndex + 1]!;
          if (sameProviderTransportRetried) {
            log.warn("upstream_retry_failed", {
              requestId,
              route,
              requestedModel,
              attemptModel,
              providerId: provider.id,
              status: err.status,
              code: err.code ?? "failed",
              latencyMs: attemptLatencyMs,
              billing_status: "not_billable",
            });
          }
          log.info("fallback_model_selected", {
            requestId,
            route,
            requestedModel,
            fromModel: attemptModel,
            toModel: nextModel,
            attemptIndex,
            providerId: provider.id,
            status: err.status,
            code: err.code ?? "failed",
            billing_status: "not_billable",
          });
          break;
        }

        if (sameProviderTransportRetried) {
          log.warn("upstream_retry_failed", {
            requestId,
            route,
            requestedModel,
            attemptModel,
            providerId: provider.id,
            status: err.status,
            code: err.code ?? "failed",
            latencyMs: attemptLatencyMs,
            billing_status: "not_billable",
          });
        }

        if (isAlias && attemptIndex > 0) {
          log.warn("fallback_model_failed", {
            requestId,
            route,
            requestedModel,
            attemptModel,
            attemptIndex,
            providerId: provider.id,
            status: err.status,
            code: err.code ?? "failed",
            billing_status: "not_billable",
          });
        }

        // P1100 — clarify public message after transport retries exhausted.
        // P8 — stable JSON when timeout and no secondary provider configured.
        let finalErr = err;
        if (
          err.code === "upstream_transport_error" &&
          (sameProviderTransportRetried || providerAttempts.length > 1)
        ) {
          finalErr = new ApiError({
            status: err.status,
            message: err.message,
            code: err.code,
            type: err.type,
            publicMessage: TRANSPORT_RETRIES_EXHAUSTED_PUBLIC_MESSAGE,
            upstreamStatus: err.upstreamStatus,
            upstreamErrorSnippet: err.upstreamErrorSnippet,
            transportErrorClass: err.transportErrorClass,
            hasHttpResponse: err.hasHttpResponse,
          });
        } else if (
          (err.code === "upstream_timeout" || isTimeout) &&
          fallbackSkippedReason === "no_secondary_provider"
        ) {
          const unhealthyHint =
            !isAutoRoutingAlias(requestedModel) &&
            isProviderCircuitOpen(provider.id)
              ? ` ${PROVIDER_TEMPORARILY_UNHEALTHY_HINT}`
              : "";
          finalErr = new ApiError({
            status: 504,
            message: err.message,
            code: "upstream_timeout",
            type: "upstream_error",
            publicMessage:
              `${NO_FALLBACK_PROVIDER_TIMEOUT_PUBLIC_MESSAGE}${unhealthyHint}`.trim(),
            upstreamStatus: err.upstreamStatus ?? 504,
            upstreamErrorSnippet: err.upstreamErrorSnippet,
            transportErrorClass: err.transportErrorClass,
            hasHttpResponse: err.hasHttpResponse,
          });
        } else if (
          (err.code === "upstream_timeout" || isTimeout) &&
          !isAutoRoutingAlias(requestedModel) &&
          isProviderCircuitOpen(provider.id)
        ) {
          finalErr = new ApiError({
            status: err.status || 504,
            message: err.message,
            code: err.code ?? "upstream_timeout",
            type: err.type ?? "upstream_error",
            publicMessage: `${err.publicMessage ?? STABLE_UPSTREAM_TIMEOUT_PUBLIC_MESSAGE} ${PROVIDER_TEMPORARILY_UNHEALTHY_HINT}`.trim(),
            upstreamStatus: err.upstreamStatus,
            upstreamErrorSnippet: err.upstreamErrorSnippet,
            transportErrorClass: err.transportErrorClass,
            hasHttpResponse: err.hasHttpResponse,
          });
        }

        if (isAlias && isChatFallbackEligible(err)) {
          // P1088 — tools-path alias exhaustion must preserve locatable
          // tool_call_not_generated (blank after auto→required retry), not
          // collapse to a generic all_upstreams_unavailable.
          const exhausted = requestHasTools(clientBody)
            ? allToolUpstreamsUnavailableError(err)
            : allUpstreamsUnavailableError();
          const routing = await logChatFailure({
            caller,
            requestId,
            requestedModel,
      requestedRaw,
      isAlias,
      attemptedModels: attempts,
            startedAt,
            err: exhausted,
            lastAttempt: finalErr,
            route,
            providerId: provider.id,
            timeoutMs: attemptTimeoutMs,
          });
          return failureResultWithSuggestions(exhausted, requestId, requestedModel, {
            routing,
            suggestSwitchModel: true,
          });
        }

        const routing = await logChatFailure({
          caller,
          requestId,
          requestedModel,
      requestedRaw,
      isAlias,
      attemptedModels: attempts,
          startedAt,
          err: finalErr,
          route,
          providerId: provider.id,
          timeoutMs: attemptTimeoutMs,
        });
        return failureResultWithSuggestions(finalErr, requestId, requestedModel, {
            routing,
          suggestSwitchModel: isTimeout,
        });
      } finally {
        await releaseGlobalUpstream();
      }
    }

    if (modelAttemptFailed && isAlias && attemptIndex < attempts.length - 1) {
      continue;
    }
  }

  const fallbackErr = requestHasTools(clientBody)
    ? allToolUpstreamsUnavailableError(lastError)
    : (lastError ?? allUpstreamsUnavailableError());
  const routing = await logChatFailure({
    caller,
    requestId,
    requestedModel,
    requestedRaw,
    isAlias,
    attemptedModels: attempts,
    startedAt,
    err: fallbackErr,
    route,
    timeoutMs: timeoutPolicy.upstreamTimeoutMs,
  });
  return failureResultWithSuggestions(fallbackErr, requestId, requestedModel, {
    suggestSwitchModel: true,
    routing,
  });
}

function failureResult(
  err: ApiError,
  requestId: string,
  requestedModel?: string,
  routing?: TokfaiRoutingEvidence
): Extract<ExecuteChatCompletionResult, { ok: false }> {
  let errorMessage = err.publicMessage;
  const errorCode = err.code ?? "failed";

  if (
    requestedModel &&
    isSlowExperimentalChatModel(requestedModel) &&
    errorCode === "upstream_timeout"
  ) {
    errorMessage =
      "gemini-3.1-pro 响应较慢或当前超时，请切换其他推荐模型。";
  }

  return {
    ok: false,
    errorCode,
    errorMessage,
    requestId,
    httpStatus: err.status,
    ...(typeof err.retryAfterSeconds === "number"
      ? { retryAfterSeconds: err.retryAfterSeconds }
      : {}),
    ...(routing ? { routing } : {}),
  };
}

async function failureResultWithSuggestions(
  err: ApiError,
  requestId: string,
  requestedModel: string,
  opts?: {
    suggestSwitchModel?: boolean;
    routing?: TokfaiRoutingEvidence;
  }
): Promise<Extract<ExecuteChatCompletionResult, { ok: false }>> {
  const base = failureResult(err, requestId, requestedModel, opts?.routing);
  if (!opts?.suggestSwitchModel) return base;

  let errorMessage = base.errorMessage;
  // P7/P8 — keep stable English upstream_timeout envelopes; do not rewrite.
  const preservePublic =
    errorMessage === NO_FALLBACK_PROVIDER_TIMEOUT_PUBLIC_MESSAGE ||
    errorMessage === STABLE_UPSTREAM_TIMEOUT_PUBLIC_MESSAGE ||
    errorMessage.includes(PROVIDER_TEMPORARILY_UNHEALTHY_HINT) ||
    errorMessage.includes("no fallback provider");
  if (
    base.errorCode === "upstream_timeout" &&
    !preservePublic &&
    !errorMessage.includes("切换")
  ) {
    errorMessage = "上游模型响应超时，请稍后重试或切换模型。";
  }

  const available = await listAvailableChatModelIds();
  const suggestedModels = available
    .filter((id) => id !== requestedModel)
    .slice(0, 8);

  return {
    ...base,
    errorMessage,
    ...(suggestedModels.length > 0 ? { suggestedModels } : {}),
  };
}

function logProviderTimeoutStats(fields: {
  requestId: string;
  route: string;
  requestedModel: string;
  resolvedModel: string;
  providerId: string;
  upstreamStatus: number;
  upstreamErrorCode: string;
  latencyMs: number;
  timeoutMs: number;
  billing_status: "not_billable";
  fallbackSkippedReason: string | null;
  nextProviderId?: string;
}): void {
  log.warn("chat_provider_timeout_stats", {
    requestId: fields.requestId,
    route: fields.route,
    requestedModel: fields.requestedModel,
    resolvedModel: fields.resolvedModel,
    providerId: fields.providerId,
    upstreamStatus: fields.upstreamStatus,
    upstreamErrorCode: fields.upstreamErrorCode,
    latencyMs: fields.latencyMs,
    timeoutMs: fields.timeoutMs,
    billing_status: fields.billing_status,
    fallbackSkippedReason: fields.fallbackSkippedReason,
    ...(fields.nextProviderId ? { nextProviderId: fields.nextProviderId } : {}),
  });
}

function normalizeUsage(usage: ChatCompletionUsage | undefined): {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cachedTokens: number | null;
} {
  return {
    promptTokens: toTokenCount(usage?.prompt_tokens),
    completionTokens: toTokenCount(usage?.completion_tokens),
    totalTokens: toTokenCount(usage?.total_tokens),
    cachedTokens: toTokenCount(usage?.prompt_tokens_details?.cached_tokens),
  };
}

/**
 * Resolve billable usage for one upstream HTTP 200 completion.
 * P998 — GRSAI all-zero usage + billable output → local UTF-8 estimate.
 */
function resolveChatAttemptUsage(args: {
  providerId: string;
  dataUsage: ChatCompletionUsage | undefined;
  requestBody: Record<string, unknown>;
  responseBody: Record<string, unknown>;
}): {
  usage: NormalizedChatUsage;
  upstreamUsage: NormalizedChatUsage;
  estimated: boolean;
} {
  const upstreamUsage = normalizeUsage(args.dataUsage);
  const estimated = shouldEstimateChatUsage({
    providerId: args.providerId,
    usage: upstreamUsage,
    responseBody: args.responseBody,
  });
  const usage = estimated
    ? estimateChatUsageFromPayload({
        requestBody: args.requestBody,
        responseBody: args.responseBody,
      })
    : coalesceUpstreamUsageTotal(upstreamUsage);
  return { usage, upstreamUsage, estimated };
}

function toTokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.trunc(value)
    : null;
}

async function assertHasCredits(userId: string): Promise<void> {
  const { data, error } = await supabase()
    .from("profiles")
    .select("credits_balance")
    .eq("id", userId)
    .maybeSingle();

  if (error) {
    throw ApiError.internal(
      `Credit precheck failed: ${error.message}`,
      "credit_precheck_failed"
    );
  }

  if (!data || toNumber(data.credits_balance) <= 0) {
    throw insufficientCreditsError();
  }
}

async function calculateCreditsCharged(
  model: string,
  usage: NormalizedChatUsage,
  tenantId?: string | null
): Promise<number> {
  const split = splitPromptAndCachedTokens(
    usage.promptTokens ?? 0,
    usage.cachedTokens ?? 0
  );
  const raw = await priceCreditsFor(
    model,
    split.inputTokens,
    usage.completionTokens ?? 0,
    tenantId,
    split.cachedTokens
  );
  return roundCreditAmount(raw);
}

function roundCreditAmount(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  return Math.ceil(amount * 1_000_000) / 1_000_000;
}

function toNumber(value: string | number | null | undefined): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") return Number(value);
  return 0;
}

function extractFinishReason(data: ChatCompletionResponse): string | null {
  const reason = data.choices?.[0]?.finish_reason;
  return typeof reason === "string" ? reason : null;
}

type FailedUsageLogFields = Pick<
  UsageLogInsert,
  | "user_id"
  | "api_key_id"
  | "tenant_id"
  | "model"
  | "status"
  | "request_id"
  | "error_code"
  | "error_message"
  | "latency_ms"
> &
  Partial<
    Pick<
      UsageLogInsert,
      | "upstream_status"
      | "upstream_error_code"
      | "safety_reason"
      | "billing_status"
      | "billable"
      | "credits_charged"
    >
  >;

function failedUsageLog(fields: FailedUsageLogFields): UsageLogInsert {
  return {
    prompt_tokens: null,
    completion_tokens: null,
    total_tokens: null,
    credits_charged: CHAT_FAILURE_CHARGE_POINTS,
    upstream_id: null,
    billable: false,
    finish_reason: null,
    upstream_status: null,
    upstream_error_code: null,
    safety_reason: null,
    ...fields,
  };
}

function upstreamFailureFields(
  err: ApiError
): Pick<UsageLogInsert, "upstream_status" | "upstream_error_code"> {
  const code = err.code;
  if (!code || !UPSTREAM_ERROR_CODES.has(code)) {
    return { upstream_status: null, upstream_error_code: null };
  }

  const upstreamStatus =
    err.upstreamStatus ??
    (code === "upstream_rate_limited"
      ? 429
      : code === "upstream_model_busy" ||
          code === "upstream_model_unavailable" ||
          code === "all_upstreams_unavailable"
        ? 503
        : code === "upstream_auth_error"
          ? 403
          : code === "upstream_timeout"
            ? 504
            : 502);

  return {
    upstream_status: upstreamStatus,
    upstream_error_code: code,
  };
}

async function recordSuccessfulUsageAndDebit(
  entry: UsageLogInsert,
  args: {
    idempotencyKey?: string | null;
    endpoint: string;
    responseSnapshot?: Record<string, unknown> | null;
  }
): Promise<void> {
  try {
    await persistSuccessfulUsageAndDebit(entry, args);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: string }).code ?? "")
        : "";

    if (code === "P0001" || message.toLowerCase().includes("insufficient_credits")) {
      throw insufficientCreditsError();
    }

    throw ApiError.internal(
      `Usage billing failed: ${message}`,
      "usage_billing_failed"
    );
  }
}

function allUpstreamsUnavailableError(): ApiError {
  return new ApiError({
    status: 503,
    message: "All fallback upstream models unavailable.",
    code: "all_upstreams_unavailable",
    type: "upstream_error",
    publicMessage: "当前可用模型繁忙，请稍后重试。",
  });
}

function allToolUpstreamsUnavailableError(lastError: ApiError | null): ApiError {
  if (
    lastError &&
    (lastError.code === "upstream_timeout" ||
      lastError.code === "all_upstreams_unavailable" ||
      lastError.code === ALL_TOOL_UPSTREAMS_UNAVAILABLE_CODE)
  ) {
    return new ApiError({
      status: 503,
      message: "All tools-capable upstream models unavailable.",
      code: ALL_TOOL_UPSTREAMS_UNAVAILABLE_CODE,
      type: "upstream_error",
      publicMessage:
        "当前支持 tool calling 的模型暂时不可用，请稍后重试或切换 auto-pro / gpt-5.5。",
      upstreamStatus: lastError.upstreamStatus,
      upstreamErrorSnippet: lastError.upstreamErrorSnippet,
    });
  }
  if (lastError) return lastError;
  return new ApiError({
    status: 503,
    message: "All tools-capable upstream models unavailable.",
    code: ALL_TOOL_UPSTREAMS_UNAVAILABLE_CODE,
    type: "upstream_error",
    publicMessage:
      "当前支持 tool calling 的模型暂时不可用，请稍后重试或切换 auto-pro / gpt-5.5。",
  });
}

async function logChatFailure(args: {
  caller: ChatCaller;
  requestId: string;
  requestedModel: string;
  /** Client-facing requested id when different from canonical. */
  requestedRaw?: string;
  isAlias?: boolean;
  attemptedModels?: string[];
  startedAt: number;
  err: ApiError;
  lastAttempt?: ApiError;
  route: string;
  providerId?: string;
  timeoutMs?: number;
  routing?: TokfaiRoutingEvidence;
}): Promise<TokfaiRoutingEvidence> {
  const {
    caller,
    requestId,
    requestedModel,
    requestedRaw = requestedModel,
    isAlias = false,
    attemptedModels,
    startedAt,
    err,
    lastAttempt,
    route,
    providerId,
    timeoutMs,
  } = args;

  const usageStatus =
    err.code === "upstream_rate_limited" ||
    err.code === "upstream_model_busy" ||
    err.code === "upstream_model_unavailable" ||
    err.code === "all_upstreams_unavailable" ||
    err.code === ALL_TOOL_UPSTREAMS_UNAVAILABLE_CODE ||
    err.code === "rate_limited" ||
    err.code === "heavy_queue_full" ||
    err.code === "heavy_queue_timeout" ||
    err.code === "heavy_queue_aborted" ||
    err.code === "too_many_requests" ||
    err.code === "too_many_concurrent_requests"
      ? "rate_limited"
      : "failed";

  const routing =
    args.routing ??
    buildFailureRoutingEvidence({
      requestId,
      requestedRaw,
      canonicalId: requestedModel,
      isAlias,
      resolvedModel: null,
      attemptedModels:
        attemptedModels && attemptedModels.length > 0
          ? attemptedModels
          : [requestedModel],
      fallbackAttempts: attemptedModels?.length ?? 1,
      latencyMs: Date.now() - startedAt,
      fallbackReason: err.code ?? "failed",
      errorCode: err.code ?? "failed",
    });

  await writeUsageLog(
    failedUsageLog({
      user_id: caller.userId,
      api_key_id: caller.apiKeyId,
      tenant_id: caller.tenantId,
      model: requestedModel,
      status: usageStatus,
      request_id: requestId,
      error_code: err.code ?? null,
      error_message: err.publicMessage,
      latency_ms: Date.now() - startedAt,
      billing_status: "not_billable",
      billable: false,
      credits_charged: 0,
      // Ops-only breadcrumb for timeout reports (not billing). Format: provider=<id>
      safety_reason: providerId ? `provider=${providerId}` : null,
      ...upstreamFailureFields(lastAttempt ?? err),
    }),
    route,
    routingEvidenceSnapshot(routing)
  );

  const fakeToolCallGuard =
    err.code === TOOL_CALL_NOT_GENERATED_CODE ||
    err.code === "provider_tool_call_not_supported";

  log.warn("chat_completion_failed", {
    ...routingEvidenceToLogFields(routing, {
      route,
      status: err.status,
      attemptedModel:
        attemptedModels?.[attemptedModels.length - 1] ?? requestedModel,
      providerId: providerId ?? null,
      providerLabel: providerId ?? null,
      upstreamStatus: (lastAttempt ?? err).upstreamStatus ?? null,
      upstreamErrorCode: (lastAttempt ?? err).code ?? null,
    }),
    code: err.code ?? "failed",
    message: err.publicMessage,
    upstreamErrorMessage: (lastAttempt ?? err).upstreamErrorSnippet,
    ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
    fakeToolCallGuard,
    ...(fakeToolCallGuard
      ? {
          hasTools: true,
          strictToolCall: true,
          upstreamReturnedToolCalls: false,
        }
      : {}),
    supportsTools: modelSupportsTools(requestedModel),
    fallbackSkippedReason:
      err.code === "upstream_timeout" ? "request_failed" : null,
  });

  return routing;
}

function insufficientCreditsError(): ApiError {
  return new ApiError({
    status: 402,
    message: "Insufficient credits.",
    // Stable API code (dashboard). Client docs also accept alias insufficient_balance.
    code: "insufficient_credits",
    type: "billing_error",
    publicMessage:
      "Insufficient balance. Please top up credits in the Tokfai dashboard.",
  });
}

/** Drop client-supplied billing/tenant fields; never read them for auth or pricing. */
function stripClientBillingOverrides(
  body: ChatCompletionRequestBody
): ChatCompletionRequestBody {
  const copy = { ...body } as Record<string, unknown>;
  for (const key of FORBIDDEN_CLIENT_BILLING_KEYS) {
    delete copy[key];
  }
  return copy as ChatCompletionRequestBody;
}

async function writeUsageLog(
  entry: UsageLogInsert,
  endpoint: string,
  responseSnapshot?: Record<string, unknown> | null
): Promise<void> {
  const routeAudit = resolveUsageRouteAudit({ clientRoute: endpoint });
  const auditFields = usageRouteAuditSnapshotFields(routeAudit);
  let snapshot = responseSnapshot ?? null;
  if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
    const existingTokfai =
      snapshot.tokfai &&
      typeof snapshot.tokfai === "object" &&
      !Array.isArray(snapshot.tokfai)
        ? (snapshot.tokfai as Record<string, unknown>)
        : {};
    snapshot = {
      ...snapshot,
      tokfai: {
        ...existingTokfai,
        ...auditFields,
      },
    };
  } else if (!snapshot) {
    snapshot = { tokfai: auditFields };
  }

  const { error } = await supabase().from("usage_logs").insert({
    ...entry,
    endpoint,
    billing_status: entry.billing_status ?? "not_billable",
    idempotency_key: entry.idempotency_key ?? null,
    billing_error: entry.billing_error ?? null,
    ...(snapshot ? { response_snapshot: snapshot } : {}),
  });
  if (error) {
    log.warn("usage_log_insert_failed", {
      requestId: entry.request_id,
      route: endpoint,
      clientRoute: endpoint,
      status: 500,
      code: "usage_log_insert_failed",
      message: "Failed to write usage log.",
    });
  }
}
