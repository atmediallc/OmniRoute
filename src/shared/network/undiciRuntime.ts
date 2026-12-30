import { createRequire } from "node:module";
import * as undici from "undici";

let realUndici: typeof undici | undefined;

/**
 * Bun substitutes its partial shim for a bare undici import. A guarded or
 * pinned socket must use the actual package, not a fetch that ignores dispatcher.
 * Resolve its explicit entry on Bun, as in upstream #20482.
 */
export function getUndiciRuntime(): typeof undici {
  if (!process.versions.bun) return undici;
  return (realUndici ??= createRequire(import.meta.url)("undici/index.js") as typeof undici);
}
