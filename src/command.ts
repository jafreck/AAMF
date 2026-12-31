const SHELL_BUILTINS = new Set([
  'assoc', 'break', 'call', 'cd', 'chdir', 'cls', 'color', 'copy', 'date', 'del', 'dir',
  'echo', 'endlocal', 'erase', 'exit', 'for', 'ftype', 'goto', 'if', 'md', 'mkdir', 'mklink',
  'move', 'path', 'pause', 'popd', 'prompt', 'pushd', 'rd', 'rem', 'ren', 'rename', 'rmdir',
  'set', 'setlocal', 'shift', 'start', 'time', 'title', 'type', 'ver', 'verify', 'vol',
  'export', 'source', 'test', 'true', 'false', 'pwd', 'eval', 'exec',
]);

const DIRECT_FORBIDDEN_GLOBAL = /[&|<>^%$`\r\n\\]/;
const DIRECT_DELAYED_EXPANSION = /![A-Za-z_]\w*!/;
const DIRECT_FORBIDDEN_UNQUOTED = /["';*?[\]~#(){}]/;
const ENV_ASSIGNMENT_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=/;
const BATCH_SCRIPT_SUFFIX = /\.(?:cmd|bat)$/i;

interface TokenizeOptions {
  readonly allowEscapes: boolean;
  readonly allowSingleQuotes: boolean;
  readonly allowAdjacentQuotes: boolean;
  readonly rejectUnclosedQuote: boolean;
  readonly separator: (ch: string) => boolean;
  readonly forbiddenUnquoted?: RegExp;
}

function tokenizeCommand(command: string, options: TokenizeOptions): string[] | undefined {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let tokenStarted = false;
  let closedQuote = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== null) {
      if (options.allowEscapes && ch === '\\' && quote === '"' && i + 1 < command.length) {
        current += command[++i]!;
      } else if (ch === quote) {
        quote = null;
        closedQuote = true;
      } else {
        current += ch;
      }
      continue;
    }
    if (options.separator(ch)) {
      if (tokenStarted) {
        tokens.push(current);
        current = '';
        tokenStarted = false;
      }
      closedQuote = false;
      continue;
    }
    if (!options.allowAdjacentQuotes && closedQuote) return undefined;
    if (ch === '"' || (options.allowSingleQuotes && ch === "'")) {
      if (!options.allowAdjacentQuotes && tokenStarted) return undefined;
      quote = ch;
      tokenStarted = true;
      continue;
    }
    if (options.allowEscapes && ch === '\\' && i + 1 < command.length) {
      current += command[++i]!;
      tokenStarted = true;
      continue;
    }
    if (options.forbiddenUnquoted?.test(ch)) return undefined;
    current += ch;
    tokenStarted = true;
  }
  if (quote !== null && options.rejectUnclosedQuote) return undefined;
  if (tokenStarted) tokens.push(current);
  return tokens;
}

export function isShellBuiltin(name: string): boolean {
  return SHELL_BUILTINS.has(name.toLowerCase());
}

export function splitCommandLine(command: string): string[] {
  return tokenizeCommand(command, {
    allowEscapes: true,
    allowSingleQuotes: true,
    allowAdjacentQuotes: true,
    rejectUnclosedQuote: false,
    separator: ch => /\s/.test(ch),
  }) ?? [];
}

export function directCommand(command: string): { command: string; args: string[] } | undefined {
  if (!command.trim() || DIRECT_FORBIDDEN_GLOBAL.test(command) || DIRECT_DELAYED_EXPANSION.test(command)) {
    return undefined;
  }
  const tokens = tokenizeCommand(command, {
    allowEscapes: false,
    allowSingleQuotes: false,
    allowAdjacentQuotes: false,
    rejectUnclosedQuote: true,
    separator: ch => ch === ' ' || ch === '\t',
    forbiddenUnquoted: DIRECT_FORBIDDEN_UNQUOTED,
  });
  const executable = tokens?.[0];
  if (
    !tokens
    || !executable
    || ENV_ASSIGNMENT_PREFIX.test(executable)
    || isShellBuiltin(executable)
    || BATCH_SCRIPT_SUFFIX.test(executable)
  ) {
    return undefined;
  }
  return { command: executable, args: tokens.slice(1) };
}
