/** Bounded lexical evidence only. Never execute, expand or interpret shell code. */
export const MAX_SHELL_COMMAND_CHARS = 4096;
const MAX_SEGMENTS = 16;

/** A single literal shell wrapper is common in exec_command clients. */
function unwrapLiteralShell(command: string): string {
  return /^(?:(?:\/usr)?\/bin\/)?(?:bash|sh|zsh)\s+-(?:lc|c)\s+'([^']*)'\s*$/.exec(command)?.[1] ?? command;
}

/**
 * Split simple lists without treating literal punctuation as shell operators.
 * Arbitrary writes, substitutions, background tasks and control structures stay
 * opaque. Only a final literal success guard and output-discard redirects are
 * recognized; neither supplies evidence of another task.
 */
export function splitNativeShellList(raw: string): string[] | null {
  if (raw.length > MAX_SHELL_COMMAND_CHARS || raw.includes("\x00")) return null;
  const command = unwrapLiteralShell(raw.trim());
  const segments: string[] = [];
  let quote = "";
  let start = 0;
  const append = (end: number): boolean => {
    const segment = command.slice(start, end).trim();
    if (!segment || segments.length >= MAX_SEGMENTS) return false;
    segments.push(segment);
    return true;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'") {
      if (i + 1 >= command.length || /[\r\n]/.test(command[i + 1])) return null;
      i++;
      continue;
    }
    if (quote !== "'" && (ch === "`" || command.startsWith("$(", i))) return null;
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ">") {
      // Literal /dev/null only, with an exact word boundary; no files or here-docs.
      const redirect = /^(?:>{1,2}[ \t]*\/dev\/null|>&[12])(?=$|[\s;|&])/.exec(command.slice(i));
      if (!redirect) return null;
      i += redirect[0].length - 1;
      continue;
    }
    if (/[<#(){}]/.test(ch)) return null;
    if (ch === "&" && command[i + 1] !== "&") return null;
    if (ch === "|" && command[i + 1] === "|") {
      return /^\s*(?:true|:)\s*$/.test(command.slice(i + 2)) && append(i) ? segments : null;
    }
    if (/[;\r\n|&]/.test(ch)) {
      if (!append(i)) return null;
      if (ch === "&" || (ch === "\r" && command[i + 1] === "\n")) i++;
      start = i + 1;
    }
  }
  return !quote && append(command.length) ? segments : null;
}

/** Keep direct argv boundaries, including arguments containing shell punctuation. */
export function nativeArgvCommand(argv: readonly string[]): string | undefined {
  if (!argv.length || argv.length > 64 || !argv.every((part) => typeof part === "string" && !part.includes("\x00"))) return undefined;
  if (argv.reduce((size, part) => size + part.length + 1, 0) > MAX_SHELL_COMMAND_CHARS) return undefined;
  if (argv.length === 3 && /^(?:(?:\/usr)?\/bin\/)?(?:bash|sh|zsh)$/.test(argv[0]) && /^(?:-c|-lc)$/.test(argv[1])) return argv[2];
  // Only an ordinary executable token, not an arbitrary shell fragment.
  if (!/^(?:(?:\/usr)?\/bin\/)?[a-zA-Z0-9_.-]+$/.test(argv[0])) return undefined;
  const executable = argv[0].replace(/^(?:(?:\/usr)?\/bin\/)/, "");
  const quoteArg = (part: string) => /^[a-zA-Z0-9_./:=@+-]+$/.test(part)
    ? part
    : "'" + part.replace(/'/g, "'\\''") + "'";
  const command = [executable, ...argv.slice(1).map(quoteArg)].join(" ");
  return command.length <= MAX_SHELL_COMMAND_CHARS ? command : undefined;
}
