import { lruMap } from "../../utils/lruMap.ts";
import type { TaskIntelligenceStatus } from "./taskIntelligence.ts";

type Entry = { failures: number; retryAt: number };
export type AnalysisDeferral = "busy" | "backoff" | "capacity";

const MAX_ACTIVE_ANALYSES = 8;
const MAX_RECOVERY_SCOPES = 256;

/**
 * Process-local admission for optional analysis. Active leases cannot be evicted
 * by the LRU of completed attempts. This bounds logical waits, not the lifetime
 * of an upstream that ignores abort. No prompts, decisions or credentials are cached.
 */
export class TaskIntelligenceGuard {
  private readonly recovery = lruMap<Entry>(MAX_RECOVERY_SCOPES);
  private readonly active = new Map<string, symbol>();

  constructor(private readonly now: () => number = Date.now) {}

  acquire(key: string): AnalysisDeferral | ((status: TaskIntelligenceStatus) => void) {
    if (this.active.has(key)) return "busy";
    const previous = this.recovery.get(key);
    if (previous && previous.retryAt > this.now()) return "backoff";
    if (this.active.size >= MAX_ACTIVE_ANALYSES) return "capacity";

    const token = Symbol();
    this.active.set(key, token);
    return (status) => {
      if (this.active.get(key) !== token) return;
      this.active.delete(key);
      if (status === "classified") {
        this.recovery.set(key, { failures: 0, retryAt: 0 });
      } else if (status === "timeout" || status === "unavailable" || status === "abstained") {
        const failures = Math.min(3, (previous?.failures ?? 0) + 1);
        this.recovery.set(key, {
          failures,
          retryAt: this.now() + 30_000 * 2 ** (failures - 1),
        });
      } else if (previous) {
        // Client cancellation does not create a new failure or erase prior history.
        this.recovery.set(key, previous);
      }
    };
  }
}
