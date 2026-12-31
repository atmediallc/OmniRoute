/** Serialize vector writes and deletes for one memory without blocking other IDs. */
const key = Symbol.for("omniroute.memory.indexOperations.v1");
const state = globalThis as typeof globalThis & { [key]?: Map<string, Promise<void>> };
const pending = (state[key] ??= new Map<string, Promise<void>>());

export function withMemoryIndexLock<T>(id: string, work: () => Promise<T>): Promise<T> {
  const previous = pending.get(id) ?? Promise.resolve();
  const result = previous.then(work);
  const settled = result.then(() => undefined, () => undefined);
  pending.set(id, settled);
  void settled.then(() => {
    if (pending.get(id) === settled) pending.delete(id);
  });
  return result;
}
