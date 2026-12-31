import { decisionFailure, type DecisionChoiceResult } from "./types.ts";
import { DECISION_DEADLINE_EXPIRED } from "./config.ts";

type Flight = {
  controller: AbortController;
  promise: Promise<DecisionChoiceResult>;
  waiters: number;
};

/**
 * Process-local, bounded coalescing of identical external decision calls.
 * A caller abort only detaches that caller. The upstream call is cancelled
 * when the last waiter leaves. No completed result is retained here.
 * A unique symbol gives an independent request the same deadline and cancellation
 * guarantees without sharing any decision.
 */
export class DecisionSingleFlight {
  private readonly active = new Map<string | symbol, Flight>();

  private readonly capacity: number;

  constructor(capacity = 128) {
    this.capacity = capacity;
  }

  async run(
    key: string | symbol,
    signal: AbortSignal | null | undefined,
    timeoutMs: number,
    execute: (signal: AbortSignal) => Promise<DecisionChoiceResult>
  ): Promise<{ result: DecisionChoiceResult; joined: boolean }> {
    if (signal?.aborted) return { result: decisionFailure("refused"), joined: false };
    let flight = this.active.get(key);
    const joined = !!flight;
    if (!flight) {
      if (this.active.size >= this.capacity) {
        return { result: decisionFailure("cooldown"), joined: false };
      }
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout>;
      const deadline = new Promise<DecisionChoiceResult>((resolve) => {
        timer = setTimeout(() => {
          resolve(decisionFailure("timeout"));
          controller.abort(DECISION_DEADLINE_EXPIRED);
        }, timeoutMs);
      });
      const created: Flight = {
        controller,
        waiters: 0,
        promise: Promise.race([
          deadline,
          Promise.resolve()
            .then(() =>
              controller.signal.aborted ? decisionFailure("refused") : execute(controller.signal)
            )
            .catch(() => decisionFailure("network_error")),
        ]).finally(() => {
          clearTimeout(timer);
          if (this.active.get(key) === created) this.active.delete(key);
        }),
      };
      flight = created;
      this.active.set(key, flight);
    }
    const current = flight;
    current.waiters += 1;
    let detach: (() => void) | undefined;
    try {
      const result = signal
        ? await Promise.race([
            current.promise,
            new Promise<DecisionChoiceResult>((resolve) => {
              const abort = () => resolve(decisionFailure("refused"));
              detach = () => signal.removeEventListener("abort", abort);
              signal.addEventListener("abort", abort, { once: true });
              if (signal.aborted) abort();
            }),
          ])
        : await current.promise;
      return { result, joined };
    } finally {
      detach?.();
      current.waiters -= 1;
      if (!current.waiters && this.active.get(key) === current) {
        this.active.delete(key);
        current.controller.abort();
      }
    }
  }
}
