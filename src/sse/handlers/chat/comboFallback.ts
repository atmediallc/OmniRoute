import { parseAutoConfig } from "@omniroute/open-sse/services/combo/autoConfig.ts";
import { getDecisionOnlyModels, isDecisionOnlyModel, runWithDecisionPolicy } from "@omniroute/open-sse/services/decision/modelPolicy.ts";
import type { HandleComboChatOptions } from "@omniroute/open-sse/services/combo/types.ts";
import {
  currentAttemptConfirmedOverload,
  runConfirmedOverloadFallback,
} from "@omniroute/open-sse/utils/confirmedOverloadFallback.ts";
import { isMarkedLocalProcessPressureResponse } from "@omniroute/open-sse/utils/localPressureResponse.ts";
import { isNoReplayResponse } from "@omniroute/open-sse/utils/noReplayResponse.ts";

export { usesConfirmedOverloadFallback } from "@omniroute/open-sse/utils/confirmedOverloadFallback.ts";

/** A confirmed upstream overload does not establish that the credential is unusable. */
export function shouldReturnConfirmedOverload(status: number): boolean {
  return status === 503 && currentAttemptConfirmedOverload();
}

export function dispatchComboWithOverloadFallback(
  dispatch: (options: HandleComboChatOptions) => Promise<Response>,
  options: HandleComboChatOptions & { correlationId?: string }
): Promise<Response> {
  return runConfirmedOverloadFallback(
    options.combo,
    (combo) => dispatch({ ...options, combo }),
    options.signal
  );
}

type GlobalFallbackOptions = {
  response: Response;
  combo?: HandleComboChatOptions["combo"];
  settings: Record<string, unknown> | null;
  confirmedOverloadOnly: boolean;
  pinnedSessionAdmissionBlocked: boolean;
  foregroundDispatches: Array<{ upstreamDispatchedAt?: number | null }>;
};

/** Global fallback is only for eligible exhausted combos, not local or no-replay failures. */
export function resolveGlobalComboFallbackModel({
  response,
  combo,
  settings,
  confirmedOverloadOnly,
  pinnedSessionAdmissionBlocked,
  foregroundDispatches,
}: GlobalFallbackOptions): string | null {
  if (response.ok || confirmedOverloadOnly || ![502, 503].includes(response.status)) return null;
  // A capacity refusal without a foreground dispatch must not escape the pool.
  if (
    pinnedSessionAdmissionBlocked &&
    !foregroundDispatches.some((s) => s.upstreamDispatchedAt != null)
  )
    return null;
  if (isMarkedLocalProcessPressureResponse(response) || isNoReplayResponse(response)) return null;
  const model = settings?.globalFallbackModel;
  if (typeof model !== "string" || !model.trim()) return null;
  if (combo?.strategy === "auto") {
    const auto = parseAutoConfig(combo, []);
    if (auto.invalidNativeJev) return null;
    if (auto.nativeJev && isDecisionOnlyModel(model.trim(), getDecisionOnlyModels(auto.decisionConfig))) return null;
  }
  return model.trim();
}

/** Global recovery is not an accepted JEV choice, including any family recovery it invokes. */
export function runGlobalComboFallback<T>(combo: HandleComboChatOptions["combo"], run: () => T): T {
  const auto = combo.strategy === "auto" ? parseAutoConfig(combo, []) : null;
  return runWithDecisionPolicy(auto?.nativeJev ? getDecisionOnlyModels(auto.decisionConfig) : new Set<string>(), run);
}
