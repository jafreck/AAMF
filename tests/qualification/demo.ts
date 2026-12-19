#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { materialize } from '../../src/agents/roles.ts';
import type { Receipt } from '../../src/agents/usage.ts';
import { proposal, result, type Assignment, type Dispatch, type DispatchMetadata, type Gate, type Issue, type Plan,
  type Result, type Role, type Verify } from '../../src/contracts.ts';
import { language } from '../../src/languages/index.ts';
import { database, migrate } from '../../src/run.ts';
import { schema } from '../../src/spec.ts';

// Deterministic ledger generator for visualizer development: `node tests/qualification/demo.ts <dir>`.
// Defects are scripted per file. The Nth write of a file takes its Nth state, so the same run always
// replays the same failures, repairs, regressions and parity findings.

const noise = (key: string) => createHash('sha256').update(key).digest().readUInt32BE() / 2 ** 32;
const between = (key: string, low: number, high: number) => low + Math.floor(noise(key) * (high - low + 1));
const pick = <T>(key: string, items: readonly T[]) => items[Math.floor(noise(key) * items.length)];
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const inside = (root: string, file: string) => root === '.' || file === root || file.startsWith(`${root}/`);
const slug = (file: string) => file.replaceAll('/', '.');
const pascal = (stem: string) => stem.replace(/(?:^|[-_])(\w)/g, (_, c: string) => c.toUpperCase());
const camel = (stem: string) => pascal(stem).replace(/^./, c => c.toLowerCase());

const task = (id: string, source: string, path: string, description: string,
  { after = [], obligation, suite = true }: { after?: string[]; obligation?: string; suite?: boolean } = {}) => ({
  id, description, sources: [source], paths: suite ? [`${path}.ts`, `${path}.test.ts`] : [`${path}.ts`],
  dependsOn: after, obligations: obligation ? [obligation] : [],
});
const unit = (id: string, root: string, mode: 'serial' | 'wide', dependsOn: string[], contract: string,
  tasks: ReturnType<typeof task>[], spine: string[] = []) => ({ id, root, mode, dependsOn, contract, tasks, spine });

function blueprint(scale: number) {
  const units = [
    unit('core', 'src/core', 'serial', [], 'Result and error primitives shared by every package', [
      task('result', 'lib/core/result.js', 'src/core/result', 'Port the Result and Option helpers', { obligation: 'error-model' }),
      task('errors', 'lib/core/errors.js', 'src/core/errors', 'Port the typed error hierarchy', { after: ['result'] }),
      task('util', 'lib/core/util.js', 'src/core/util', 'Port clamp, chunk and hexdump helpers', { after: ['errors'] }),
    ], ['src/core/index.ts']),
    unit('parser', 'src/parser', 'wide', ['core'], 'Tokenize and parse documents into a typed syntax tree', [
      task('lexer', 'lib/parser/lexer.js', 'src/parser/lexer', 'Port the streaming lexer'),
      task('tokens', 'lib/parser/tokens.js', 'src/parser/tokens', 'Port the token table and kinds'),
      task('ast', 'lib/parser/ast.js', 'src/parser/ast', 'Port the syntax tree node classes'),
      task('grammar', 'lib/parser/grammar.js', 'src/parser/grammar', 'Port the recursive-descent grammar rules'),
      task('parse', 'lib/parser/parse.js', 'src/parser/parse', 'Port the parse entry point that joins lexer, grammar and tree',
        { after: ['lexer', 'ast', 'grammar'], obligation: 'parse-roundtrip' }),
    ]),
    unit('codec', 'src/codec', 'serial', ['core'], 'Binary framing and text encodings', [
      task('varint', 'lib/codec/varint.js', 'src/codec/varint', 'Port LEB128 varint encode and decode'),
      task('framing', 'lib/codec/framing.js', 'src/codec/framing', 'Port length-prefixed frame reader and writer',
        { after: ['varint'], obligation: 'wire-format' }),
      task('base64', 'lib/codec/base64.js', 'src/codec/base64', 'Port the base64 codec', { after: ['framing'] }),
    ]),
    unit('io', 'src/io', 'serial', ['parser', 'codec'], 'Streaming readers and writers over frames and documents', [
      task('reader', 'lib/io/reader.js', 'src/io/reader', 'Port the chunked stream reader', { obligation: 'stream-semantics' }),
      task('writer', 'lib/io/writer.js', 'src/io/writer', 'Port the buffered stream writer', { after: ['reader'] }),
    ], ['src/io/index.ts']),
    unit('cli', 'src/cli', 'serial', ['io', 'parser'], 'Command line surface with stable exit codes', [
      task('args', 'lib/cli/args.js', 'src/cli/args', 'Port the argument parser'),
      task('commands', 'lib/cli/commands.js', 'src/cli/commands', 'Port the subcommand table', { obligation: 'cli-exit-codes' }),
      task('main', 'lib/cli/main.js', 'src/cli/main', 'Port the process entry point', { after: ['args', 'commands'] }),
    ]),
    unit('tests-support', 'tests/support', 'serial', ['core'], 'Fixtures and matchers shared by test suites', [
      task('fixtures', 'lib/test/fixtures.js', 'tests/support/fixtures', 'Port the sample document fixtures', { suite: false }),
      task('matchers', 'lib/test/matchers.js', 'tests/support/matchers', 'Port the custom assertion matchers',
        { after: ['fixtures'], obligation: 'matcher-api', suite: false }),
    ]),
  ];
  for (let i = 2; i <= scale; i++) {
    units.push(unit(`ext${i}`, `src/ext${i}`, 'wide', ['core'], `Extension adapter family ${i}`,
      ['alpha', 'beta', 'gamma'].map(name => task(`${name}${i}`, `lib/ext${i}/${name}.js`, `src/ext${i}/${name}`,
        `Port the ${name} adapter of extension ${i}`))));
  }
  return units;
}

// Per-file states by write index: 0 is the implementer, later entries are resolver edits.
const script: Record<string, string[]> = {
  'src/parser/lexer.ts': ['task-test', 'ok'],
  'src/parser/grammar.ts': ['task-build', 'task-test', 'ok'],
  'src/parser/ast.ts': ['workspace-build', 'ok'],
  'src/codec/varint.ts': ['task-lint', 'ok'],
  'src/codec/framing.ts': ['workspace-test', 'noedit', 'ok'],
  'src/codec/base64.ts': ['audit', 'cold-test', 'ok'],
  'src/core/result.ts': ['cold-test', 'ok'],
  'src/io/reader.ts': ['unit-test', 'ok'],
  'src/io/writer.ts': ['workspace-test', 'workspace-test#regress', 'ok'],
  'src/cli/commands.ts': ['parity', 'ok'],
  'src/cli/main.ts': ['workspace-lint', 'workspace-lint', 'ok'],
  'tests/support/matchers.ts': ['workspace-lint', 'cold-test', 'ok'],
};

const defects: Record<string, string> = {
  'src/codec/base64.ts': 'Decoding accepts unpadded input, but the source rejects it with a RangeError.',
  'src/cli/commands.ts': 'An unknown subcommand exits with code 1; the source prints the usage banner and exits with 64.',
};

interface Marker { state: string; tokens: string[]; edit: number }
type Files = [string, Marker][];

async function scan(cwd: string) {
  const files: Files = [];
  for (const entry of await readdir(cwd, { recursive: true, withFileTypes: true })) {
    const file = relative(cwd, join(entry.parentPath, entry.name));
    if (!entry.isFile() || !file.endsWith('.ts') || file.startsWith('.git/') || file.includes('node_modules/')) continue;
    const text = await readFile(join(cwd, file), 'utf8');
    const state = /^\/\/ demo:state (\S+)$/m.exec(text)?.[1] ?? 'ok';
    files.push([file, { state, tokens: state.split(','), edit: Number(/^\/\/ demo:edit (\d+)$/m.exec(text)?.[1] ?? 0) }]);
  }
  return files.sort(([a], [b]) => a.localeCompare(b));
}

function render(path: string, state: string, edit: number) {
  const stem = basename(path, '.ts').replace(/\.test$/, '');
  const name = camel(stem);
  const head = [`// demo:state ${state}`, `// demo:edit ${edit}`, `// ${path}`];
  if (path.endsWith('.test.ts')) {
    return [...head, "import { describe, expect, it } from 'vitest';", `import { ${name} } from './${stem}.ts';`, '',
      `describe('${stem}', () => {`, `  it('keeps the source behavior for ${between(path, 3, 9)} documented cases', () => {`,
      `    expect(${name}('sample')).toBe(${name}('sample'));`, '  });', '', `  it('rejects input beyond the limit', () => {`,
      `    expect(() => ${name}('x'.repeat(4096), { limit: ${between(path, 8, 64)} })).toThrow();`, '  });', '});', ''].join('\n');
  }
  return [...head, `export interface ${pascal(stem)}Options { strict?: boolean; limit?: number }`, '',
    `export function ${name}(input: string, options: ${pascal(stem)}Options = {}): string {`,
    `  const limit = options.limit ?? ${between(path, 64, 4096)};`,
    "  if (input.length > limit) throw new RangeError(`input exceeds ${limit} characters`);",
    `  return options.strict ? input.normalize('NFC') : input;`, '}', ''].join('\n');
}

const span: Record<string, [number, number]> = {
  'task-build': [180, 1400], 'task-test': [250, 2600], 'task-lint': [30, 320], 'unit-build': [900, 3200],
  'unit-test': [1400, 6800], 'workspace-build': [2400, 9000], 'workspace-test': [4200, 21000],
  'workspace-lint': [350, 1900], 'cold-build': [9000, 26000], 'cold-test': [12000, 41000],
};
const exits = { build: 2, test: 1, lint: 1 };
const kinds = { task: ['build', 'test', 'lint'], unit: ['build', 'test'], workspace: ['build', 'test', 'lint'],
  cold: ['build', 'test'] } as const;
const compilerErrors: Record<string, string[]> = {
  ast: ["error TS2339: Property 'children' does not exist on type 'Node'.",
    "error TS2532: Object is possibly 'undefined'."],
  grammar: ["error TS2322: Type 'string | undefined' is not assignable to type 'string'.",
    "error TS7006: Parameter 'rule' implicitly has an 'any' type."],
  default: ["error TS2345: Argument of type 'Uint8Array' is not assignable to parameter of type 'Buffer'.",
    "error TS2322: Type 'number | undefined' is not assignable to type 'number'."],
};
const assertions: Record<string, [string, string]> = {
  lexer: ['tokenizes escaped quotes', "expected [ 'a', 'b' ] to deeply equal [ 'a', '\"', 'b' ]"],
  grammar: ['reports the failing offset', "expected 'offset 7' to contain 'offset 12'"],
  framing: ['round-trips a multi-byte frame', 'expected 6 to be 5 // Object.is equality'],
  reader: ['yields the final partial chunk', 'expected [ Uint8Array(4), Uint8Array(4) ] to have length 3'],
  writer: ['flushes pending bytes on close', 'expected undefined to deeply equal Uint8Array(3) [ 1, 2, 3 ]'],
  base64: ['decodes unpadded input', 'expected [Function] to throw RangeError but it did not'],
  result: ['maps an error through andThen', "expected { ok: false } to deeply equal { ok: false, error: 'E_PARSE' }"],
  matchers: ['prints a unified diff on mismatch', "expected 'Expected 3 tokens' to contain 'Received 2 tokens'"],
  default: ['accepts empty input', 'expected [Function] to not throw but RangeError was thrown'],
};
const lintRules: Record<string, string> = {
  varint: 'Expected a `for-of` loop instead of a `for` loop with a single iteration variable  unicorn/no-for-loop',
  main: 'Promise returned in function argument where a void return was expected  @typescript-eslint/no-misused-promises',
  matchers: 'Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any',
  default: "'buffer' is assigned a value but never used  @typescript-eslint/no-unused-vars",
};
const entry = <T>(table: Record<string, T>, file: string) => table[basename(file, '.ts')] ?? table.default;

function gate(scope: keyof typeof kinds, kind: 'build' | 'test' | 'lint', files: Files): Gate {
  const name = `${scope}-${kind}`;
  const failing = files.filter(([, marker]) => marker.tokens.some(token => token.split('#')[0] === name));
  const key = `${name}:${files.map(([file, marker]) => `${file}:${marker.state}:${marker.edit}`).join('|')}`;
  const durationMs = between(key, ...span[name]);
  const target = scope === 'unit' ? ` ${dirname(files[0]?.[0] ?? '.')}` : '';
  const count = files.length;
  if (!failing.length) {
    const lines = {
      build: ['> tsc --noEmit -p tsconfig.json', `Checked ${count} files in ${(durationMs / 1000).toFixed(1)}s`, 'Found 0 errors.'],
      test: [`> vitest run${target}`, ` Test Files  ${Math.ceil(count / 2)} passed (${Math.ceil(count / 2)})`,
        `      Tests  ${count * 3 + 1} passed (${count * 3 + 1})`, `   Duration  ${durationMs}ms`],
      lint: [`> oxlint --type-aware${target}`, `Finished in ${Math.max(7, durationMs / 9 | 0)}ms on ${count} files.`,
        'Found 0 warnings and 0 errors.'],
    }[kind];
    return { name, passed: true, diagnostics: lines.join('\n'), durationMs, exitCode: 0 };
  }
  const spot = (file: string, marker: Marker, i: number) => `${between(`${file}:${marker.edit}:${i}`, 4, 96)}`;
  const rows = failing.flatMap(([file, marker]) => {
    const at = `${file}:${marker.edit}`;
    if (kind === 'build') {
      return [0, 1].map(i => `${file}(${spot(file, marker, i)},${between(`${at}:${i}:col`, 3, 40)}): ${pick(`${at}:${i}`, entry(compilerErrors, file))}`);
    }
    const [title, detail] = entry(assertions, file);
    const suite = file.replace(/\.ts$/, '.test.ts');
    if (kind === 'test') {
      return [` FAIL  ${suite} > ${basename(file, '.ts')} > ${title}`, `AssertionError: ${detail}`,
        ` ❯ ${suite}:${spot(file, marker, 2)}:${between(`${at}:col`, 5, 30)}`];
    }
    return [file, `  ${spot(file, marker, 3)}:${between(`${at}:col`, 3, 30)}  error  ${entry(lintRules, file)}`];
  });
  const total = failing.length;
  const footer = {
    build: [`Found ${rows.length} errors in ${total} file${total > 1 ? 's' : ''}.`],
    test: [` Test Files  ${total} failed | ${Math.max(count / 2 | 0, 1)} passed`, `      Tests  ${total} failed | ${count * 3} passed`],
    lint: [`✖ ${total} problem${total > 1 ? 's' : ''} (${total} errors, 0 warnings)`],
  }[kind];
  const header = { build: '> tsc --noEmit -p tsconfig.json', test: `> vitest run${target}`, lint: `> oxlint --type-aware${target}` }[kind];
  const findings: Issue[] | undefined = scope === 'task' ? undefined : failing.map(([file, marker]) => {
    const variant = marker.tokens.find(token => token.startsWith(`${name}#`))?.split('#')[1];
    return { id: `${slug(file)}.${kind}${variant ? `.${variant}` : ''}`, message: `${name} fails in ${file}`, paths: [file],
      obligations: [], severity: 'major', category: kind };
  });
  return { name, passed: false, diagnostics: [header, ...rows, ...footer].join('\n'), durationMs, exitCode: exits[kind],
    ...(findings && { findings }) };
}

const verify: Verify = async subject => {
  if (subject.scope === 'scaffold') {
    return [
      { name: 'scaffold-build', passed: true, durationMs: 1840, exitCode: 0,
        diagnostics: '> tsc --noEmit -p tsconfig.json\nChecked 1 file in 1.8s\nFound 0 errors.' },
      { name: 'manifest-policy', passed: true, durationMs: 62, exitCode: 0,
        diagnostics: 'package.json: type=module, no install scripts\npackage-lock.json: 0 prohibited dependencies' },
    ];
  }
  const { scope, unit: owner } = subject;
  const files = (await scan(subject.cwd)).filter(([file]) => scope !== 'unit' || !owner || inside(owner.root, file));
  await sleep(between(`${scope}:${files.map(([file, marker]) => `${file}${marker.edit}`).join()}`, 3, 14));
  return kinds[scope].map(kind => gate(scope, kind, files));
};

const profile: Record<Role, { turns: [number, number]; output: [number, number] }> = {
  architect: { turns: [4, 7], output: [5000, 9000] }, implementer: { turns: [6, 14], output: [1200, 5200] },
  integrator: { turns: [3, 6], output: [300, 1500] }, resolver: { turns: [4, 10], output: [400, 2600] },
  auditor: { turns: [2, 6], output: [250, 1400] }, 'e2e-tester': { turns: [5, 9], output: [1500, 5000] },
  'doc-writer': { turns: [2, 4], output: [700, 2500] },
};
// USD per million tokens: input, output, cache read, cache write.
const prices: Record<string, [number, number, number, number]> = {
  'claude-opus-4.5': [15, 75, 1.5, 18.75], 'claude-sonnet-4.5': [3, 15, 0.3, 3.75],
  'claude-haiku-4.5': [1, 5, 0.1, 1.25], 'gpt-5.1-codex': [1.25, 10, 0.125, 1.25],
};

function receipt(request: ReturnType<typeof materialize>, role: Role, model: string, salt: string, cached: boolean,
  durationMs: number): Receipt {
  const { turns, output } = profile[role];
  const rounds = between(`${salt}:turns`, ...turns);
  const prefix = Math.ceil(request.prefix.length / 3.7);
  const fresh = Math.ceil(request.suffix.length / 3.7) + rounds * between(`${salt}:fresh`, 350, 900);
  const write = cached ? 0 : prefix;
  const read = prefix * (cached ? rounds : rounds - 1);
  const generated = between(`${salt}:out`, ...output);
  const [input, out, cacheRead, cacheWrite] = prices[model] ?? prices['claude-sonnet-4.5'];
  return {
    input: fresh + read + write, output: generated, cacheRead: read, cacheWrite: write,
    cost: (fresh * input + generated * out + read * cacheRead + write * cacheWrite) / 1_000_000,
    durationMs, queueMs: 0, observedModel: model, coverage: 'complete', costSource: 'provider',
    pricing: { [model]: { input, output: out, cacheRead, cacheWrite } },
  };
}

const e2eSuites: Record<string, string> = {
  'tests/e2e/roundtrip.test.ts': `import { describe, expect, it } from 'vitest';
import { decodeFrames, encodeFrames } from '../../src/codec/index.ts';
import { parse } from '../../src/parser/parse.ts';
import { sampleDocument } from '../support/fixtures.ts';

describe('document round trip', () => {
  it('survives framing and parsing without loss', () => {
    const document = sampleDocument();
    expect(parse(decodeFrames(encodeFrames(document)))).toEqual(parse(document));
  });

  it('rejects a truncated frame with the source error text', () => {
    expect(() => decodeFrames(encodeFrames(sampleDocument()).slice(0, -1))).toThrow('truncated frame');
  });
});
`,
  'tests/e2e/cli.test.ts': `import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('exits with 64 for an unknown subcommand and prints usage', () => {
  const run = () => execFileSync('node', ['dist/cli/main.js', 'frobnicate'], { encoding: 'utf8', stdio: 'pipe' });
  expect(run).toThrow(expect.objectContaining({ status: 64 }));
});
`,
};
const docs: Record<string, string> = {
  'README.md': `# textkit

Typed port of the textkit toolkit: parse documents, frame them on the wire and stream them through a CLI.

## Packages

- \`core\`: results, option helpers and the error hierarchy.
- \`parser\`: lexer, grammar and the syntax tree.
- \`codec\`: varint, frame and base64 codecs.
- \`io\`: chunked readers and buffered writers.
- \`cli\`: the \`textkit\` command with stable exit codes.

Run \`npm test\` for unit and end-to-end suites.
`,
  'docs/architecture.md': `# Architecture

The dependency order is core, then parser and codec, then io, then cli. Test helpers live in tests/support and depend only on core.

## Exit codes

| Code | Meaning |
| ---- | ------- |
| 0 | success |
| 2 | invalid arguments |
| 64 | unknown subcommand |
`,
};

function sourceText(file: string) {
  const stem = basename(file, '.js');
  const name = camel(stem);
  return ['\'use strict\';', '', `/** ${pascal(stem)}: reference implementation, ${between(file, 24, 220)} lines in the original. */`,
    `function ${name}(input, options) {`, '  options = options || {};',
    `  var limit = options.limit || ${between(file, 64, 4096)};`,
    "  if (input.length > limit) throw new RangeError('input exceeds ' + limit + ' characters');",
    '  return options.strict ? input.normalize("NFC") : input;', '}', '', `module.exports = { ${name}: ${name} };`, ''].join('\n');
}

export async function demo(root: string, options: { scale?: number } = {}) {
  const scale = Math.max(1, Math.floor(options.scale ?? 1));
  const dir = resolve(root);
  // The demo never deletes anything: it writes only into a new or empty directory.
  await mkdir(dir, { recursive: true });
  if ((await readdir(dir)).length) throw new Error(`${dir} is not empty; choose a new or empty directory for the demo`);
  await mkdir(join(dir, 'source'));
  const spec = schema.parse({
    projectName: 'textkit', guidance: 'Port the textkit toolkit to strict TypeScript. Keep exit codes and wire formats identical.',
    source: { language: 'javascript', path: join(dir, 'source') },
    target: { language: 'typescript', outputPath: join(dir, 'target') },
    verification: { auditMode: 'every-task', stage4ParallelWidth: 3 },
    pipeline: { stateDir: join(dir, 'state') },
    agents: {
      concurrency: 6,
      tiers: { fast: { model: 'claude-haiku-4.5' }, balanced: { model: 'claude-sonnet-4.5' },
        frontier: { model: 'claude-opus-4.5', effort: 'high' } },
      byRole: {
        architect: { tier: 'frontier' }, implementer: { tier: 'balanced' }, integrator: { tier: 'balanced' },
        resolver: { model: 'gpt-5.1-codex', effort: 'high' }, auditor: { tier: 'fast' },
        'e2e-tester': { model: 'gpt-5.1-codex', effort: 'medium' }, 'doc-writer': { tier: 'fast' },
      },
      retryEscalation: { tier: 'frontier', onAttempt: 3 },
    },
  });
  const units = blueprint(scale);
  const plan: Plan = proposal.parse({
    architecture: 'Layered ES modules: core underpins parser and codec, io composes both for streaming, cli exposes the toolkit.',
    charter: 'Preserve observable behavior, wire formats and exit codes.',
    units,
    obligations: [
      { id: 'error-model', description: 'Errors keep their names, codes and messages' },
      { id: 'parse-roundtrip', description: 'Parsing a document and printing it again is lossless' },
      { id: 'wire-format', description: 'Frames are byte-for-byte compatible with the reference encoder' },
      { id: 'stream-semantics', description: 'Readers and writers preserve chunk boundaries and backpressure' },
      { id: 'cli-exit-codes', description: 'The command line exits with the documented status codes' },
      { id: 'matcher-api', description: 'Custom matchers report the same failure messages' },
    ],
    finalization: { tests: Object.keys(e2eSuites), documentation: Object.keys(docs) },
  });
  const sources = plan.units.flatMap(u => u.tasks.flatMap(t => t.sources));
  const home = new Map(plan.units.flatMap(u => u.tasks.flatMap(t => t.obligations.map(id => [id, t.paths[0]] as const))));
  const hints = language(spec, spec.target.language).hints;
  const visits = new Map<string, number>();
  const cached = new Set<string>();
  let proposals = 0;

  const put = async (cwd: string, file: string, text: string) => {
    await mkdir(dirname(join(cwd, file)), { recursive: true });
    await writeFile(join(cwd, file), text);
  };
  const next = (file: string) => {
    const n = visits.get(file) ?? 0;
    visits.set(file, n + 1);
    return { n, state: script[file]?.[n] ?? 'ok' };
  };
  const cite = (a: Assignment, id: string, parity: Record<string, string>) => {
    const preferred = home.get(id);
    return parity[id] ?? (preferred && a.scope.includes(preferred) ? preferred : a.scope[0]);
  };

  async function implement(a: Assignment, cwd: string): Promise<Result> {
    const { task: item } = JSON.parse(a.instructions) as { task: { description: string } };
    for (const file of a.scope) {
      const { n, state } = next(file);
      await put(cwd, file, render(file, state, n));
    }
    return result.parse({ status: 'pass', outputFiles: [...a.scope],
      summary: `${item.description}. Ported ${a.scope.length} files with the original signatures and mirrored the reference cases.` });
  }

  async function repair(a: Assignment, cwd: string): Promise<Result> {
    const defective = (await scan(cwd)).filter(([file, marker]) => marker.state !== 'ok' && a.scope.some(root => inside(root, file)));
    const changed: string[] = [];
    for (const [file] of defective) {
      const { n, state } = next(file);
      if (state === 'noedit') continue;
      await put(cwd, file, render(file, state, n));
      changed.push(file);
    }
    if (!defective.length) {
      const file = a.findings[0].paths.find(path => path.endsWith('.ts')) ?? a.scope[0];
      await put(cwd, file, render(file, 'ok', next(file).n));
      changed.push(file);
    }
    const summary = changed.length
      ? `Repaired ${a.findings.length} finding${a.findings.length > 1 ? 's' : ''} in ${changed.join(', ')}: ${a.findings[0].message.split('\n')[0]}`
      : 'The reported failure could not be reproduced from the assigned paths; no edit was made.';
    return result.parse({ status: 'pass', summary, outputFiles: changed });
  }

  async function integrate(a: Assignment, cwd: string): Promise<Result> {
    const [file] = a.scope;
    const surface = dirname(file);
    const modules = a.job === 'spine' ? [] : (await readdir(join(cwd, surface))).filter(name =>
      name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== basename(file)).sort();
    await put(cwd, file, a.job === 'spine'
      ? `// ${surface} public surface, populated once every task is accepted\nexport {};\n`
      : [`// ${surface} public surface`, ...modules.map(name => `export * from './${name}';`), ''].join('\n'));
    return result.parse({ status: 'pass', outputFiles: [file],
      summary: a.job === 'spine' ? `Reserved the ${surface} barrel.` : `Re-exported ${modules.length} modules from the ${surface} barrel.` });
  }

  async function finalize(a: Assignment, cwd: string): Promise<Result> {
    for (const file of a.scope) await put(cwd, file, (a.role === 'e2e-tester' ? e2eSuites : docs)[file]);
    return result.parse({ status: 'pass', outputFiles: [...a.scope],
      summary: a.role === 'e2e-tester' ? `Authored ${a.scope.length} end-to-end suites that cross package boundaries.`
        : `Documented the ${a.scope.length} entry points and the exit code table.` });
  }

  async function review(a: Assignment, cwd: string): Promise<Result> {
    const shard = a.job === 'discovery' || a.job === 'verdict';
    const parity: Record<string, string> = shard ? JSON.parse(a.instructions).sourceParity : {};
    const causes: Record<string, string[]> = shard ? {} : JSON.parse(a.evidence ?? '{}').causes ?? {};
    const token = shard ? 'parity' : 'audit';
    const states = new Map(await scan(cwd));
    const flagged = a.scope.filter(file => states.get(file)?.tokens.some(item => item.split('#')[0] === token));
    if (flagged.length) {
      const findings = flagged.map(file => ({
        id: `${basename(file, '.ts')}-${shard ? 'parity' : 'semantics'}`, paths: [file], obligations: [], severity: 'major' as const,
        category: shard ? 'parity' : 'semantics', message: defects[file] ?? `${file} diverges from the reference behavior.`,
      }));
      return result.parse({ status: 'failed', findings, checkedFiles: [...a.scope], witnessed: [],
        summary: `Found ${findings.length} behavioral difference${findings.length > 1 ? 's' : ''} while comparing with the source.` });
    }
    const reasons = ['Compared exported signatures and error paths with the source module',
      'Traced the documented cases through the ported implementation', 'Checked boundary values against the reference tests'];
    return result.parse({
      status: 'pass', checkedFiles: [...a.scope], witnessed: [...a.obligations], confirmed: a.findings.map(f => f.id),
      summary: `Read ${a.scope.length} files against ${a.obligations.length} obligation${a.obligations.length === 1 ? '' : 's'}; behavior matches the source.`,
      citations: [
        ...a.obligations.map(id => ({ id, path: cite(a, id, parity), line: between(`${a.workId}:${id}`, 1, 60),
          reason: pick(`${a.workId}:${id}:reason`, reasons) })),
        ...a.findings.map(f => ({ id: f.id, path: causes[f.id]?.[0] ?? f.paths[0], reason: 'The causal edit removes the reported difference' })),
      ],
    });
  }

  async function respond(a: Assignment, cwd: string): Promise<Result> {
    switch (a.role) {
      case 'architect': {
        const flawed = proposals++ === 0;
        const incomplete = { ...plan, units: plan.units.map(u => u.id === 'tests-support' ? { ...u, tasks: u.tasks.slice(0, 1) } : u) };
        return result.parse({ status: 'pass', plan: flawed ? incomplete : plan,
          summary: `Split ${sources.length} source files into ${plan.units.length} units with ${plan.obligations.length} behavioral obligations.` });
      }
      case 'implementer': return implement(a, cwd);
      case 'resolver': return repair(a, cwd);
      case 'integrator': return integrate(a, cwd);
      case 'e2e-tester':
      case 'doc-writer': return finalize(a, cwd);
      case 'auditor': return review(a, cwd);
    }
  }

  const dispatch: Dispatch = async (a, env, accounting) => {
    const request = materialize(spec, hints, a);
    const model = request.route.model ?? 'claude-sonnet-4.5';
    const salt = `${a.workId}:${a.role}:${a.job}:${a.attempt}`;
    const metadata = (retry: DispatchMetadata['retry'], parent?: string): DispatchMetadata => ({
      backend: spec.agents.runtime, job: request.job, effort: request.route.effort, context: request.route.context ?? null,
      toolsHash: digest(JSON.stringify(request.grants)), environmentHash: digest(`${process.platform}:${process.arch}:${model}`),
      retry, ...(parent && { parent }),
    });
    const draw = noise(`${salt}:fault`);
    let retry: DispatchMetadata['retry'] = 'initial';
    let parent: string | undefined;
    if (draw < 0.06) {
      const lost = performance.now();
      parent = accounting.start(request.prefixHash, model, request.promptHash, metadata('initial'));
      await sleep(between(`${salt}:lost`, 5, 40));
      retry = draw < 0.03 ? 'transport' : 'schema';
      accounting.finish(parent, { durationMs: performance.now() - lost, queueMs: 0, coverage: 'unknown' } as Receipt,
        retry === 'transport' ? 'Transport closed before the first token (ECONNRESET)'
          : 'Response failed schema validation: citations.0.path is required');
    }
    const started = performance.now();
    const invocation = accounting.start(request.prefixHash, model, request.promptHash, metadata(retry, parent));
    await sleep(between(`${salt}:latency`, 5, 40));
    const output = await respond(a, env.cwd);
    const warm = cached.has(request.prefixHash);
    cached.add(request.prefixHash);
    accounting.finish(invocation, receipt(request, a.role, model, salt, warm, performance.now() - started));
    return output;
  };

  await migrate(spec, 'run', 'final', AbortSignal.timeout(600_000), {
    index: async () => ({
      files: sources, root: spec.source.path, fingerprint: 'textkit-1.4.0',
      overview: `textkit 1.4.0: ${sources.length} CommonJS modules across core, parser, codec, io, cli and test helpers.`,
      context: async paths => paths.map(file => `// ${file}\n${sourceText(file)}`).join('\n'),
    }),
    verify, dispatch,
  });
  return { stateDir: spec.pipeline.stateDir, db: database(spec) };
}

if (import.meta.main) {
  const target = process.argv[2];
  if (!target) {
    console.error('Usage: node tests/qualification/demo.ts <directory> [scale]');
    process.exit(2);
  }
  console.log((await demo(target, { scale: Number(process.argv[3] ?? 1) })).db);
}
