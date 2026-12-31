import { lruMap } from "../../utils/lruMap.ts";
import type { TaskIntelligenceStatus } from "./taskIntelligence.ts";

type Entry = { active?: symbol; failures: number; retryAt: number };
export type AnalysisDeferral = "busy" | "backoff";

/**
 * Optional analysis only: never waits, never caches decisions or prompt data,
 * never mutates provider health. Each authenticated combo/model scope has its
 * own bounded recovery state. The clock is injectable for deterministic tests.
 */
export class TaskIntelligenceGuard {
  private readonly entries = lruMap<Entry>(256);

  constructor(private readonly now: () => number = Date.now) {}

  acquire(key: string): AnalysisDeferral | ((status: TaskIntelligenceStatus) => void) {
    const previous = this.entries.get(key);
    if (previous?.active) return "busy";
    if (previous && previous.retryAt > this.now()) return "backoff";

    const token = Symbol();
    const entry: Entry = { active: token, failures: previous?.failures ?? 0, retryAt: 0 };
    this.entries.set(key, entry);
    return (status) => {
      // Ignore completion from an evicted or superseded lease.
      if (this.entries.get(key)?.active !== token) return;
      if (status === "classified") {
        this.entries.set(key, { failures: 0, retryAt: 0 });
      } else if (status === "timeout" || status === "unavailable" || status === "abstained") {
        const failures = Math.min(3, entry.failures + 1);
        this.entries.set(key, {
          failures,
          retryAt: this.now() + 30_000 * 2 ** (failures - 1),
        });
      } else {
        // Client cancellation is not an auxiliary/provider failure.
        this.entries.set(key, { failures: entry.failures, retryAt: 0 });
      }
    };
  }
}
