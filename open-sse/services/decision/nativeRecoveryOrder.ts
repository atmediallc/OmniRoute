/** Restore Jev's model preferences on surviving primary routes only. */
export function restoreNativeRecoveryOrder<T extends { executionKey: string }>(
  targets: T[],
  primaryKeys: ReadonlySet<string>,
  modelOrder: readonly string[],
  modelOf: (target: T) => string
): { targets: T[]; rankedHead: boolean } {
  const positions = new Map<string, number>();
  for (const model of modelOrder) {
    if (!positions.has(model)) positions.set(model, positions.size);
  }
  const primary = targets
    .filter((target) => primaryKeys.has(target.executionKey))
    .map((target) => ({ target, rank: positions.get(modelOf(target)) ?? Number.POSITIVE_INFINITY }));
  // No remaining positive-ranked route: leave operational fallback unchanged.
  if (!primary.some(({ rank }) => Number.isFinite(rank))) {
    return { targets, rankedHead: false };
  }
  // Stable within each model: account preferences and affinity stay intact.
  primary.sort((a, b) => (a.rank === b.rank ? 0 : a.rank < b.rank ? -1 : 1));
  let index = 0;
  const ordered = targets.map((target) =>
    primaryKeys.has(target.executionKey) ? primary[index++].target : target
  );
  // The already-admitted primary tier precedes ordinary reserve routes. No
  // missing route is recreated and no non-primary route is promoted.
  const head = ordered.indexOf(primary[0].target);
  return {
    targets: head > 0 ? [ordered[head], ...ordered.slice(0, head), ...ordered.slice(head + 1)] : ordered,
    rankedHead: true,
  };
}
