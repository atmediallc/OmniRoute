/** Account admission for optional analysis. No I/O and no model selection. */
export interface AnalysisConnection {
  id: string;
  provider: string;
  [key: string]: unknown;
}

export function activeAnalysisConnections(
  rows: readonly unknown[],
  provider: string,
  scope: ReadonlySet<string> | null
): AnalysisConnection[] {
  const result = new Map<string, AnalysisConnection>();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const value = row as Record<string, unknown>;
    if (typeof value.id !== "string" || !value.id.trim() ||
        value.provider !== provider || value.isActive === false ||
        (scope && !scope.has(value.id))) continue;
    if (!result.has(value.id)) result.set(value.id, { ...value, id: value.id, provider });
  }
  return [...result.values()];
}

/** Provider-wide discovery cannot authorize a model on a free-only account.
 * Require a positive account-local admission for such accounts; when an
 * ordinary account has its own catalog, do not send a model absent from it.
 */
export function admitAnalysisConnections<T extends AnalysisConnection>(
  connections: readonly T[],
  refs: readonly { id: string; freeOnly: boolean }[],
  admitted: Readonly<Record<string, readonly { id: string }[]>>,
  model: string
): T[] {
  const byId = new Map(refs.map((ref) => [ref.id, ref]));
  return connections.filter((connection) => {
    const ref = byId.get(connection.id);
    if (!ref) return false;
    const rows = Object.hasOwn(admitted, connection.id) ? admitted[connection.id] : undefined;
    if (ref.freeOnly || (rows && rows.length > 0)) return rows?.some((row) => row.id === model) === true;
    return true;
  });
}
