import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Spec } from '../configuration.ts';
import type { ModuleRequest } from './modules.ts';

// Only identify literal command positions and script operands. Never evaluate
// shell text, expand host variables, or treat arbitrary arguments as files.
function programs(command: string): string[][] {
  const result: string[][] = [];
  let argv: string[] = [];
  let word = '', quote = '';
  function flush() {
    if (word) argv.push(word);
    word = '';
  }
  for (let i = 0; i <= command.length; i++) {
    const c = command[i] ?? '\n';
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
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const file = join(directory, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  // A command supplied by the candidate's local bin directory is bound by
  // the tree, not by the operator checkout. Otherwise the gate cannot pass.
  return null;
}

function fingerprint(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const start = fstatSync(fd, { bigint: true });
    if (!start.isFile()) throw new Error('Expected a regular verification tool');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let interpreter: string | undefined;
    for (let offset = 0; ; ) {
      const n = readSync(fd, buffer);
      if (!n) break;
      if (!offset && buffer[0] === 35 && n > 1 && buffer[1] === 33) {
        interpreter = buffer.toString('utf8', 2, Math.min(n, 256)).split('\n')[0].trim();
      }
      hash.update(buffer.subarray(0, n));
      offset += n;
    }
    const end = fstatSync(fd, { bigint: true });
    if (start.ctimeNs !== end.ctimeNs || start.size !== end.size) throw new Error('Verification tool changed while reading');
    return { hash: hash.digest('hex'), interpreter };
  } finally {
    closeSync(fd);
  }
}

const script = /\.(?:[cm]?[jt]sx?|py|pl|rb|php|lua|r|sh|bash|zsh|ps1|jar|dll|wasm)$/i;
const interpreter = /^(?:node|deno|bun|python[\d.]*|perl|ruby|php|lua|Rscript|(?:ba|z|da)?sh|pwsh|dotnet)$/;
const local = /^\$\{?AAMF_(?:SOURCE_PATH|TARGET_PATH|ORACLE_DIR|ORACLE_ASSETS|ORACLE_POLICY_CONFIG|TEST_REPORT_DIR|UNIT_PATH)\}?(?:\/|$)/;
const helpers: Record<string, string[]> = {
  cargo: ['rustc'], cmake: ['cc', 'c++'], mvn: ['java', 'javac'], npm: ['node'], npx: ['node'],
};

export function toolchain(spec: Spec, commands: Spec['target']['commands']) {
  const files = new Map<string, ReturnType<typeof fingerprint>>();
  function identify(values: (string | undefined)[]) {
    const tools = new Map<string, { path: string; hash: string } | null>();
    const modules = new Map<string, ModuleRequest>();
    function pin(name: string, executable: boolean) {
      if (name.startsWith('file:')) name = fileURLToPath(name);
      if (tools.has(name)) return;
      if (name.split('/').includes('..') || (!local.test(name) && /[$`~]/.test(name)) ||
          (executable && !name.includes('/') && /[*?{}]/.test(name))) {
        throw new Error('Cannot pin a dynamic verification tool; use a literal path or a tracked script');
      }
      if (!isAbsolute(name) && (!executable || name.includes('/'))) return;
      const file = findTool(name);
      if (!file) {
        tools.set(name, null);
        return;
      }
      const path = realpathSync(file);
      if (executable) accessSync(path, constants.X_OK);
      const identity = files.get(path) ?? fingerprint(path);
      files.set(path, identity);
      tools.set(name, { path, hash: identity.hash });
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
      const tool = basename(name);
      if (Object.hasOwn(helpers, tool)) for (const helper of helpers[tool]) pin(helper, true);
      if (tool === 'env' || tool === 'exec' || tool === 'command') {
        if (argv[0] === '-S') argv.shift();
        if (argv[0]?.startsWith('-')) throw new Error('Cannot pin this wrapper; use a fixed verification script');
        return inspect(argv);
      }
      if (tool === 'eval') throw new Error('Cannot pin eval; use a fixed verification script');
      const shell = /^(?:ba|z|da)?sh$/.test(tool);
      let expectsScript = interpreter.test(tool) || tool === '.';
      for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (shell && /^-[a-z]*c$/.test(arg)) {
          for (const nested of programs(argv[i + 1] ?? '')) inspect(nested);
          return;
        }
        if (expectsScript && /^python[\d.]*$/.test(tool) && arg === '-m') {
          const module = argv[i + 1];
          const command = findTool(name);
          if (!module || !/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*$/.test(module) || !command || !isAbsolute(command)) {
            throw new Error('Cannot pin the Python module; use an installed interpreter and literal module name');
          }
          modules.set(JSON.stringify([command, module]), { command, module });
          break;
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
        if (expectsScript || script.test(arg)) pin(arg, false);
        expectsScript = false;
      }
    }
    pin('/bin/sh', true);
    for (const command of values) if (command) for (const argv of programs(command)) inspect(argv);
    return { executables: Object.fromEntries(tools), modules: [...modules.values()] };
  }
  const oracle = spec.oracle;
  return {
    capture: oracle && identify([oracle.captureCommand]),
    verification: identify([
      ...Object.entries(commands).filter(([key]) => !key.endsWith('Runner')).map(([, value]) => value),
      spec.policy.sourcePolicyCommand, oracle?.verifyCommand, oracle?.differentialCommand, oracle?.policyCommand,
      oracle?.unitCommand, oracle?.mutationCommand, ...Object.values(oracle?.sliceCommands ?? {}),
    ]),
  };
}
