import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Spec } from '../configuration.ts';
import { defaultShell, preservesPosixMode, resolveExecutable, stripExecutableExtension } from '../platform.ts';
import type { LanguagePack, ModuleRequest } from './contract.ts';

function programs(command: string): string[][] {
  const isWin = !preservesPosixMode();
  const result: string[][] = [];
  let argv: string[] = [];
  let word = '';
  let quote = '';
  function flush() {
    if (word) argv.push(word);
    word = '';
  }
  for (let i = 0; i <= command.length; i++) {
    const c = command[i] ?? '\n';
    if (isWin) {
      if (c === '"') quote = quote ? '' : '"';
      else if (!quote && c === '^') {
        if (++i >= command.length) throw new Error('Incomplete verification command escape');
        if (command[i] !== '\n') word += command[i];
      } else if (!quote && /[\n;|&]/.test(c)) {
        flush();
        if (argv.length) result.push(argv);
        argv = [];
      } else if (!quote && /\s/.test(c)) flush();
      else word += c;
      continue;
    }
    if (c === quote) quote = '';
    else if (!quote && (c === '"' || c === "'")) quote = c;
    else if (quote !== "'" && c === '\\') {
      if (++i >= command.length) throw new Error('Incomplete verification command escape');
      if (command[i] !== '\n') word += command[i];
    } else if (quote !== "'" && (c === '`' || (c === '$' && command[i + 1] === '('))) {
      throw new Error('Cannot pin command substitution; use a fixed verification script');
    } else if (!quote && /[\n;|&]/.test(c)) {
      flush();
      if (argv.length) result.push(argv);
      argv = [];
    } else if (!quote && /\s/.test(c)) flush();
    else word += c;
  }
  if (quote) throw new Error('Unclosed verification command quote');
  return result;
}

function findTool(name: string) {
  if (isAbsolute(name)) return name;
  return resolveExecutable(name);
}

function fingerprint(file: string) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const start = fstatSync(fd, { bigint: true });
    if (!start.isFile()) throw new Error('Expected a regular verification tool');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let interpreter: string | undefined;
    for (let offset = 0; ;) {
      const n = readSync(fd, buffer);
      if (!n) break;
      if (!offset && buffer[0] === 35 && n > 1 && buffer[1] === 33) {
        interpreter = buffer.toString('utf8', 2, Math.min(n, 256)).split('\n')[0].trim();
      }
      hash.update(buffer.subarray(0, n));
      offset += n;
    }
    const end = fstatSync(fd, { bigint: true });
    const changed = preservesPosixMode() ? start.ctimeNs !== end.ctimeNs : start.mtimeNs !== end.mtimeNs;
    if (changed || start.size !== end.size) throw new Error('Verification tool changed while reading');
    return { hash: hash.digest('hex'), interpreter };
  } finally {
    closeSync(fd);
  }
}

const shellInterpreters = /^(?:(?:ba|z|da)?sh|pwsh)$/;
const local = /^(?:\$\{?AAMF_(?:SOURCE_PATH|TARGET_PATH|ORACLE_DIR|ORACLE_ASSETS|ORACLE_POLICY_CONFIG|TEST_REPORT_DIR|UNIT_PATH)\}?|%AAMF_(?:SOURCE_PATH|TARGET_PATH|ORACLE_DIR|ORACLE_ASSETS|ORACLE_POLICY_CONFIG|TEST_REPORT_DIR|UNIT_PATH)%)(?:[\\/]|$)/;

export interface ToolchainPin {
  readonly executables: Record<string, { path: string; hash: string } | null>;
  readonly modules: { packId: string; request: ModuleRequest }[];
}

export function collectToolchain(packs: readonly LanguagePack[], spec: Spec, commands: Spec['target']['commands']) {
  const helpers = new Map<string, string[]>();
  const interpreters = new Set<string>(['sh', 'bash', 'zsh', 'dash', 'pwsh', 'cmd']);
  const scriptExtensions = new Set<string>(['.sh', '.bash', '.zsh', '.ps1', '.cmd', '.bat', '.wasm']);
  const moduleExtractors: { packId: string; extract: NonNullable<NonNullable<LanguagePack['toolchain']>['extractModules']> }[] = [];
  for (const pack of packs) {
    const adapter = pack.toolchain;
    if (!adapter) continue;
    for (const [tool, deps] of Object.entries(adapter.helperTools ?? {})) {
      helpers.set(tool, [...new Set([...(helpers.get(tool) ?? []), ...deps])]);
    }
    for (const name of adapter.interpreters ?? []) interpreters.add(name);
    for (const ext of adapter.scriptExtensions ?? []) scriptExtensions.add(ext.toLowerCase());
    if (adapter.extractModules) moduleExtractors.push({ packId: pack.id, extract: adapter.extractModules });
  }
  const isInterpreter = (tool: string) =>
    interpreters.has(tool) || [...interpreters].some(prefix => tool.startsWith(prefix) && /^[\d.]*$/.test(tool.slice(prefix.length)));
  const isScript = (arg: string) => {
    const lower = arg.toLowerCase();
    return [...scriptExtensions].some(ext => lower.endsWith(ext));
  };

  const files = new Map<string, ReturnType<typeof fingerprint>>();
  function identify(values: (string | undefined)[]): ToolchainPin {
    const tools = new Map<string, { path: string; hash: string } | null>();
    const modules = new Map<string, { packId: string; request: ModuleRequest }>();
    function pin(name: string, executable: boolean) {
      if (name.startsWith('file:')) name = fileURLToPath(name);
      if (tools.has(name)) return;
      const hasSlash = /[\\/]/.test(name);
      if (name.split(/[\\/]/).includes('..') || (!local.test(name) && /[$`~]/.test(name)) ||
          (executable && !hasSlash && /[*?{}]/.test(name))) {
        throw new Error('Cannot pin a dynamic verification tool; use a literal path or a tracked script');
      }
      if (!isAbsolute(name) && (!executable || hasSlash)) return;
      const file = findTool(name);
      if (!file) {
        tools.set(name, null);
        return;
      }
      const resolved = realpathSync(file);
      if (executable) accessSync(resolved, preservesPosixMode() ? constants.X_OK : constants.R_OK);
      const identity = files.get(resolved) ?? fingerprint(resolved);
      files.set(resolved, identity);
      tools.set(name, { path: resolved, hash: identity.hash });
      if (executable && identity.interpreter) inspect(identity.interpreter.split(/\s+/));
    }
    function inspect(argv: string[]) {
      while (/^[A-Za-z_]\w*=/.test(argv[0])) {
        if (argv[0].startsWith('PATH=')) throw new Error('Cannot pin an overridden verification PATH');
        argv.shift();
      }
      const name = argv.shift();
      if (!name) return;
      pin(name, true);
      const tool = stripExecutableExtension(basename(name));
      for (const helper of helpers.get(tool) ?? []) pin(helper, true);
      if (tool === 'env' || tool === 'exec' || tool === 'command') {
        if (argv[0] === '-S') argv.shift();
        if (argv[0]?.startsWith('-')) throw new Error('Cannot pin this wrapper; use a fixed verification script');
        return inspect(argv);
      }
      if (tool === 'eval') throw new Error('Cannot pin eval; use a fixed verification script');
      const shell = shellInterpreters.test(tool);
      const cmdShell = !preservesPosixMode() && tool.toLowerCase() === 'cmd';
      let expectsScript = isInterpreter(tool) || tool === '.';
      for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if ((shell && /^-[a-z]*c$/.test(arg)) || (cmdShell && /^\/c$/i.test(arg))) {
          for (const nested of programs(argv[i + 1] ?? '')) inspect(nested);
          return;
        }
        if (expectsScript) {
          let matched = false;
          for (const { packId, extract } of moduleExtractors) {
            const found = extract([name, ...argv.slice(i)], tool, findTool);
            if (found.length) {
              for (const request of found) {
                modules.set(JSON.stringify([packId, request.command, request.module]), { packId, request });
              }
              matched = true;
            }
          }
          if (matched) break;
        }
        if (expectsScript && /^(?:-e|-c|--eval|--print|-m)$/.test(arg)) break;
        if (/^--?(?:token|password|secret|key|auth|credentials|env-file)$/i.test(arg)) { i++; continue; }
        const option = /^--(?:script|loader|import|require)(?:=(.+))?$/.exec(arg);
        if (option) {
          const file = option[1] ?? argv[++i];
          if (file) pin(file, false);
          continue;
        }
        if (arg.startsWith('-')) continue;
        if (expectsScript || isScript(arg)) pin(arg, false);
        expectsScript = false;
      }
    }
    pin(defaultShell(), true);
    for (const command of values) if (command) for (const argv of programs(command)) inspect(argv);
    return { executables: Object.fromEntries(tools), modules: [...modules.values()] };
  }
  const oracle = spec.oracle;
  return {
    capture: oracle && identify([oracle.captureCommand]),
    verification: identify([
      ...Object.entries(commands).filter(([key]) => !key.endsWith('Runner')).map(([, value]) => value),
      oracle?.verifyCommand, oracle?.differentialCommand, oracle?.mutationCommand,
    ]),
  };
}
