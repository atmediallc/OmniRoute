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

  constructor(capacity = 128, private readonly now: () => number = () => performance.now()) {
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
      const expiresAt = this.now() + timeoutMs;
      const expired = () => this.now() >= expiresAt;
      const expire = () => {
        controller.abort(DECISION_DEADLINE_EXPIRED);
        return decisionFailure("timeout");
      };
      let timer: ReturnType<typeof setTimeout>;
      const deadline = new Promise<DecisionChoiceResult>((resolve) => {
        timer = setTimeout(() => {
          resolve(expire());
        }, timeoutMs);
      });
      const created: Flight = {
        controller,
        waiters: 0,
        promise: Promise.race([
          deadline,
          Promise.resolve()
            .then(() => {
              if (expired()) return expire();
              return controller.signal.aborted ? decisionFailure("refused") : execute(controller.signal);
            })
            .then((result) => expired() ? expire() : result)
            .catch(() => expired() ? expire() : decisionFailure("network_error")),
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
      return { result: signal?.aborted ? decisionFailure("refused") : result, joined };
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
