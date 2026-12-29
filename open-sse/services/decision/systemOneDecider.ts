/**
 * `systemone` decider: TypeSafe System One through the base client (#15278,
 * typesafe/systemOne.ts), whose transport is the guarded decision transport.
 */
import {
  evaluateSystemOneChoice,
  TYPESAFE_PROVIDER_ID,
  type SystemOneChoiceResult,
  type EvaluateSystemOneChoiceOptions,
  type SystemOneChoiceUnavailable,
} from "../typesafe/systemOne.ts";
import { randomBytes } from "node:crypto";
import { opaqueTokenFingerprint } from "../../utils/opaqueTokenFingerprint.ts";
import {
  createDecisionCooldown,
  DECISION_DEADLINE_EXPIRED,
  DECISION_FAILURE_COOLDOWN_MS,
  type DecisionCooldown,
} from "./config.ts";
import { validatedDecisionProbabilities } from "./policy.ts";
import { resolveDecisionApiKey } from "./credentials.ts";
import {
  decisionFailure,
  toLoggableModelName,
  type Decider,
  type DecisionChoiceResult,
} from "./types.ts";

export interface SystemOneDeciderOptions {
  /** TypeSafe decision model; the client default (`jev-latest`) when unset. */
  model?: string;
  connectionId?: string;
  timeoutMs: number;
  apiKeyAllowedConnections?: string[] | null;
  resolveApiKey?: () => Promise<string | null>;
  evaluate?: (options: EvaluateSystemOneChoiceOptions) => Promise<SystemOneChoiceResult>;
  now?: () => number;
  cooldown?: DecisionCooldown;
}

// Separate from generic HTTP endpoints. Keyed by the resolved credential so
// a different account or a rotated key is not blocked by another account.
const nativeCooldown = createDecisionCooldown();
const cooldownSecret = randomBytes(32);
const ACCOUNT_COOLDOWN_MS = 300_000;

export function createSystemOneDecider(options: SystemOneDeciderOptions): Decider {
  const evaluate = options.evaluate ?? evaluateSystemOneChoice;
  const now = options.now ?? Date.now;
  const cooldown =
    options.cooldown ?? (options.evaluate ? createDecisionCooldown(now) : nativeCooldown);
  const resolveApiKey =
    options.resolveApiKey ??
    (() =>
      resolveDecisionApiKey({
        provider: TYPESAFE_PROVIDER_ID,
        connectionId: options.connectionId,
        apiKeyAllowedConnections: options.apiKeyAllowedConnections,
      }));

  return async (request): Promise<DecisionChoiceResult> => {
    if (request.signal?.aborted) return decisionFailure("refused");
    const apiKey = await resolveApiKey();
    // A delayed credential lookup must not start a paid call after cancellation.
    if (request.signal?.aborted) return decisionFailure("refused");
    if (!apiKey) return decisionFailure("missing_credential");
    const key = opaqueTokenFingerprint(apiKey, { key: cooldownSecret });
    if (cooldown.remainingMs(key) > 0) return decisionFailure("cooldown");
    const startedAt = now();
    // The enclosing flight starts its deadline before credential lookup.
    // If it expires during evaluation, back off even when the transport
    // has not settled. A caller cancellation is not a provider failure.
    const onAbort = () => {
      if (request.signal?.reason === DECISION_DEADLINE_EXPIRED) cooldown.trip(key);
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });
    let result: SystemOneChoiceResult;
    try {
      result = await evaluate({
        apiKey,
        state: request.state,
        criteria: request.options,
        instructions: request.instructions,
        model: options.model,
        timeoutMs: options.timeoutMs,
        signal: request.signal,
      });
    } catch {
      if (request.signal?.aborted) return decisionFailure("refused");
      cooldown.trip(key);
      return decisionFailure("network_error");
    } finally {
      request.signal?.removeEventListener("abort", onAbort);
    }
    if (request.signal?.aborted) return decisionFailure("refused");
    if (result.ok) {
      const distribution = validatedDecisionProbabilities(
        {
          ok: true,
          choice: result.choice,
          confidence: result.confidence,
          probabilities: result.probabilities,
          latencyMs: 0,
        },
        request.options
      );
      if (!Object.hasOwn(request.options, result.choice)) return decisionFailure("out_of_menu");
      if (
        !distribution ||
        distribution[result.choice] + 1e-6 < Math.max(...Object.values(distribution))
      )
        return decisionFailure("invalid_response");
      return {
        ok: true,
        choice: result.choice,
        confidence: result.confidence,
        probabilities: result.probabilities,
        ...(result.inputTokens !== null &&
        result.outputTokens !== null &&
        Number.isSafeInteger(result.inputTokens) &&
        Number.isSafeInteger(result.outputTokens) &&
        result.inputTokens >= 0 &&
        result.outputTokens >= 0
          ? { usage: { inputTokens: result.inputTokens, outputTokens: result.outputTokens } }
          : {}),
        ...(toLoggableModelName(result.model) && {
          backendModel: toLoggableModelName(result.model),
        }),
        latencyMs: Math.max(0, now() - startedAt),
      };
    }
    // `strict: false` does not narrow the `ok` union, so name the unavailable variant.
    const failure = result as SystemOneChoiceUnavailable;
    if (failure.reason === "missing_api_key") return decisionFailure("missing_credential");
    if (failure.reason === "empty_criteria") return decisionFailure("not_configured");
    if (failure.reason === "http_error") {
      const status = failure.status;
      if (!request.signal?.aborted) {
        if (status === 401 || status === 402 || status === 403) {
          cooldown.trip(key, ACCOUNT_COOLDOWN_MS);
        } else if (status === 429 || (status !== null && status >= 500 && status <= 599)) {
          const delay = failure.retryAfterMs;
          cooldown.trip(
            key,
            typeof delay === "number" && Number.isFinite(delay) && delay >= 0
              ? Math.min(ACCOUNT_COOLDOWN_MS, Math.max(DECISION_FAILURE_COOLDOWN_MS, delay))
              : DECISION_FAILURE_COOLDOWN_MS
          );
        }
      }
      return decisionFailure("http_error", { status });
    }
    if (!request.signal?.aborted && (failure.reason === "timeout" || failure.reason === "network_error")) {
      cooldown.trip(key);
    }
    return decisionFailure(failure.reason);
  };
}
