import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { indexCodebase } from '@jafreck/lore';
import { parseConfig } from '../src/config.ts';
import { planSchema } from '../src/contracts.ts';
import { readLoreOverview } from '../src/knowledge/index.ts';
import { serve } from '../src/observability/server.ts';
import { claim, finish, open } from '../src/state/schema.ts';
import {
  addGuidance,
  finishAttempt,
  recordCheckpoint,
  recordEvent,
  savePlan,
  setRunHead,
  setSourceBinding,
  startAttempt,
  updateTask,
  updateUnit,
} from '../src/state/store.ts';

const DEMO_SOURCES: Readonly<Record<string, string>> = {
  'src/parser/ast.ts': [
    'export interface Token { kind: string; value: string; }',
    'export interface AstNode { kind: string; children: AstNode[]; }',
    'export function buildNode(tok: Token): AstNode {',
    '  return { kind: tok.kind, children: [] };',
    '}',
  ].join('\n') + '\n',
  'src/parser/lexer.ts': [
    "import type { Token } from './ast.ts';",
    'export function tokenize(input: string): Token[] {',
    "  return input.split(' ').map(value => ({ kind: 'word', value }));",
    '}',
  ].join('\n') + '\n',
  'src/parser/parse.ts': [
    "import { buildNode, type AstNode } from './ast.ts';",
    "import { tokenize } from './lexer.ts';",
    'export function parseSource(text: string): AstNode {',
    '  const tokens = tokenize(text);',
    "  return buildNode(tokens[0] ?? { kind: 'empty', value: '' });",
    '}',
  ].join('\n') + '\n',
  'src/core/codec.ts': [
    "import type { AstNode } from '../parser/ast.ts';",
    'export function encode(value: AstNode): Uint8Array {',
    '  return new TextEncoder().encode(JSON.stringify(value));',
    '}',
    'export function decode(bytes: Uint8Array): AstNode {',
    '  return JSON.parse(new TextDecoder().decode(bytes)) as AstNode;',
    '}',
  ].join('\n') + '\n',
  'src/storage/engine.ts': [
    "import type { AstNode } from '../parser/ast.ts';",
    'export interface Store { path: string; last?: AstNode; }',
    'export function openStore(path: string): Store {',
    '  return { path };',
    '}',
    'export function persistSnapshot(store: Store, node: AstNode): void {',
    '  store.last = node;',
    '}',
  ].join('\n') + '\n',
  'src/core/runtime.ts': [
    "import { parseSource } from '../parser/parse.ts';",
    "import { openStore, persistSnapshot } from '../storage/engine.ts';",
    "import { encode } from './codec.ts';",
    'export interface RuntimeConfig { storePath: string; }',
    'export interface Runtime { config: RuntimeConfig; }',
    'export function createRuntime(cfg: RuntimeConfig): Runtime {',
    '  return { config: cfg };',
    '}',
    'export function runPipeline(rt: Runtime): Uint8Array {',
    "  const node = parseSource('demo');",
    '  persistSnapshot(openStore(rt.config.storePath), node);',
    '  return encode(node);',
    '}',
  ].join('\n') + '\n',
  'src/cli/main.ts': [
    "import { createRuntime, runPipeline } from '../core/runtime.ts';",
    'export function printHelp(): void {}',
    'export function main(argv: string[]): number {',
    '  if (!argv.length) { printHelp(); return 0; }',
    '  const rt = createRuntime({ storePath: argv[0]! });',
    '  return runPipeline(rt).length;',
    '}',
  ].join('\n') + '\n',
};

const ENTRY_POINTS = ['src/cli/main.ts'];

async function seedLoreDb(dbPath: string, sourceDir: string) {
  for (const [relPath, contents] of Object.entries(DEMO_SOURCES)) {
    const dest = join(sourceDir, relPath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, contents, 'utf8');
  }
  await indexCodebase({
    rootDir: sourceDir,
    dbPath,
    respectGitignore: false,
  });
}

function seedRunDb(runDbPath: string, outDir: string) {
  const spec = parseConfig({
    name: 'visualize-demo',
    stateDir: outDir,
    source: { path: join(outDir, 'source'), languages: ['typescript'] },
    target: { path: join(outDir, 'out'), language: 'javascript' },
  }, outDir);
  const planDef = planSchema.parse({
    architecture: 'Modular runtime separating CLI, parser, storage, and core units.',
    units: [
      {
        id: 'parser',
        root: 'out/parser',
        contract: 'Tokenizes and parses source text into AST nodes.',
        dependsOn: [],
        tasks: [
          { id: 't-parser-ast', description: 'Port AST definitions', sources: ['src/parser/ast.ts'], paths: ['out/parser/ast.js'], dependsOn: [] },
          { id: 't-parser-lexer', description: 'Port lexer', sources: ['src/parser/lexer.ts'], paths: ['out/parser/lexer.js'], dependsOn: ['t-parser-ast'] },
          { id: 't-parser-parse', description: 'Port recursive parser', sources: ['src/parser/parse.ts'], paths: ['out/parser/parse.js'], dependsOn: ['t-parser-lexer'] },
        ],
      },
      {
        id: 'storage',
        root: 'out/storage',
        contract: 'Persists and decodes AST snapshots.',
        dependsOn: ['parser'],
        tasks: [
          { id: 't-storage-engine', description: 'Port storage engine', sources: ['src/storage/engine.ts'], paths: ['out/storage/engine.js'], dependsOn: [] },
        ],
      },
      {
        id: 'core',
        root: 'out/core',
        contract: 'Orchestrates runtime pipeline and AST encoding.',
        dependsOn: ['parser', 'storage'],
        tasks: [
          { id: 't-core-codec', description: 'Port AST encoder/decoder', sources: ['src/core/codec.ts'], paths: ['out/core/codec.js'], dependsOn: [] },
          { id: 't-core-runtime', description: 'Port runtime orchestration', sources: ['src/core/runtime.ts'], paths: ['out/core/runtime.js'], dependsOn: ['t-core-codec'] },
        ],
      },
      {
        id: 'cli',
        root: 'out/cli',
        contract: 'Parses argv and drives runtime.',
        dependsOn: ['core'],
        tasks: [
          { id: 't-cli-main', description: 'Port CLI entrypoint', sources: ['src/cli/main.ts'], paths: ['out/cli/main.js'], dependsOn: [] },
        ],
      },
    ],
  });

  const db = open(runDbPath);
  try {
    const writer = claim(db, spec);
    const rev0 = { commit: '0'.repeat(40), tree: '1'.repeat(40) };
    const setAttemptWindow = db.prepare('UPDATE attempts SET started_at = ?, ended_at = ?, duration_ms = ? WHERE id = ?');
    const baseTime = Date.now() - 260_000;

    setSourceBinding(writer, { fingerprint: 'demo-fp', manifest: null });
    setRunHead(writer, rev0, 'running');
    recordCheckpoint(writer, { name: 'init', stage: 0, revision: rev0 });

    const aPlan = startAttempt(writer, { scope: 'setup', kind: 'plan', role: 'planner', model: 'claude-sonnet-4', baseCommit: rev0.commit });
    finishAttempt(writer, aPlan, { status: 'passed', summary: 'Planned 4 units and 7 tasks', usage: { input: 14200, output: 1900, cost: 0.068 }, durationMs: 9_400 });
    setAttemptWindow.run(baseTime, baseTime + 9_400, 9_400, aPlan);
    savePlan(writer, planDef);
    recordCheckpoint(writer, { name: 'plan', stage: 1, revision: rev0 });

    const aScaf = startAttempt(writer, { scope: 'setup', kind: 'scaffold', role: 'worker', model: 'claude-sonnet-4', baseCommit: rev0.commit });
    finishAttempt(writer, aScaf, { status: 'passed', resultCommit: '2'.repeat(40), summary: 'Created compiling target skeleton', usage: { input: 11800, output: 1400, cost: 0.052 }, durationMs: 11_200 });
    setAttemptWindow.run(baseTime + 10_000, baseTime + 21_200, 11_200, aScaf);

    const aScafCheck = startAttempt(writer, { scope: 'setup', kind: 'check', baseCommit: '2'.repeat(40) });
    finishAttempt(writer, aScafCheck, {
      status: 'passed',
      resultCommit: '2'.repeat(40),
      summary: 'Checks passed',
      checks: [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 1_800, output: 'Build succeeded' }],
      durationMs: 1_800,
    });
    setAttemptWindow.run(baseTime + 21_500, baseTime + 23_300, 1_800, aScafCheck);
    recordCheckpoint(writer, { name: 'skeleton', stage: 2, revision: rev0 });
    addGuidance(db, { scope: 'global', body: 'Use strict ESM and zero external packages', origin: 'config' });
    addGuidance(db, { scope: 'unit', targetId: 'parser', body: 'Include line/column diagnostics in syntax errors', origin: 'operator' });

    const a1 = startAttempt(writer, { unitId: 'parser', taskId: 't-parser-ast', kind: 'task', role: 'worker', model: 'claude-sonnet-4', baseCommit: rev0.commit });
    finishAttempt(writer, a1, { status: 'passed', resultCommit: 'a'.repeat(40), summary: 'Ported AST', usage: { input: 18400, output: 2300, cost: 0.089 }, durationMs: 14_200 });
    setAttemptWindow.run(baseTime + 24_000, baseTime + 38_200, 14_200, a1);
    updateTask(writer, 't-parser-ast', { status: 'done', baseCommit: rev0.commit, commitSha: 'a'.repeat(40), attempts: 1 });

    const a2 = startAttempt(writer, { unitId: 'parser', taskId: 't-parser-lexer', kind: 'task', role: 'worker', model: 'claude-sonnet-4', baseCommit: 'a'.repeat(40) });
    finishAttempt(writer, a2, { status: 'passed', resultCommit: 'b'.repeat(40), summary: 'Ported lexer', usage: { input: 21600, output: 2800, cost: 0.107 }, durationMs: 18_600 });
    setAttemptWindow.run(baseTime + 39_000, baseTime + 57_600, 18_600, a2);
    updateTask(writer, 't-parser-lexer', { status: 'done', baseCommit: 'a'.repeat(40), commitSha: 'b'.repeat(40), attempts: 1 });

    const a3 = startAttempt(writer, { unitId: 'parser', taskId: 't-parser-parse', kind: 'task', role: 'worker', model: 'claude-sonnet-4', baseCommit: 'b'.repeat(40) });
    finishAttempt(writer, a3, { status: 'passed', resultCommit: 'c'.repeat(40), summary: 'Ported recursive parser', usage: { input: 24100, output: 3150, cost: 0.119 }, durationMs: 22_400 });
    setAttemptWindow.run(baseTime + 58_500, baseTime + 80_900, 22_400, a3);
    updateTask(writer, 't-parser-parse', { status: 'done', baseCommit: 'b'.repeat(40), commitSha: 'c'.repeat(40), attempts: 1 });

    const a4 = startAttempt(writer, { unitId: 'parser', kind: 'check', baseCommit: 'c'.repeat(40) });
    finishAttempt(writer, a4, {
      status: 'failed',
      summary: '1 check(s) failed',
      diagnostics: '[test (hard, exit 1)]\nAssertionError: expected line 4 on syntax error',
      checks: [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 210, output: 'Exit 0' },
        { name: 'test', passed: false, severity: 'hard', exitCode: 1, durationMs: 410, output: 'AssertionError: expected line 4' },
      ],
      durationMs: 620,
    });
    setAttemptWindow.run(baseTime + 81_200, baseTime + 81_820, 620, a4);

    const a5 = startAttempt(writer, { unitId: 'parser', kind: 'repair', role: 'worker', model: 'claude-sonnet-4', baseCommit: 'c'.repeat(40) });
    finishAttempt(writer, a5, { status: 'passed', resultCommit: 'd'.repeat(40), summary: 'Reported line/column diagnostics in parser errors', usage: { input: 16200, output: 1900, cost: 0.077 }, durationMs: 11_400 });
    setAttemptWindow.run(baseTime + 82_200, baseTime + 93_600, 11_400, a5);

    const a6 = startAttempt(writer, { unitId: 'parser', kind: 'check', baseCommit: 'd'.repeat(40) });
    finishAttempt(writer, a6, {
      status: 'passed',
      resultCommit: 'd'.repeat(40),
      summary: 'Checks passed',
      checks: [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 190, output: 'Exit 0' },
        { name: 'test', passed: true, severity: 'hard', exitCode: 0, durationMs: 380, output: '12 passed; 0 failed' },
      ],
      durationMs: 570,
    });
    setAttemptWindow.run(baseTime + 94_000, baseTime + 94_570, 570, a6);

    const a7 = startAttempt(writer, { unitId: 'parser', kind: 'review', role: 'reviewer', model: 'claude-sonnet-4', baseCommit: 'd'.repeat(40) });
    finishAttempt(writer, a7, {
      status: 'passed',
      summary: 'Clean unit review',
      findings: [{ id: 'p-1', severity: 'minor', paths: ['out/parser/parse.js'], message: 'Helper function could be inlined' }],
      usage: { input: 12100, output: 850, cost: 0.049 },
      durationMs: 7_200,
    });
    setAttemptWindow.run(baseTime + 95_000, baseTime + 102_200, 7_200, a7);
    updateUnit(writer, 'parser', { status: 'done', mergedCommit: 'd'.repeat(40), repairAttempts: 1, reviewRounds: 1 });
    recordCheckpoint(writer, { name: 'unit:parser', stage: 3, revision: { commit: 'd'.repeat(40), tree: '1'.repeat(40) }, unitId: 'parser' });

    for (const [unitId, taskIds, commitChar, startOffset] of [
      ['storage', ['t-storage-engine'], 'e', 103_000],
      ['core', ['t-core-codec', 't-core-runtime'], 'f', 118_000],
      ['cli', ['t-cli-main'], '9', 136_000],
    ] as const) {
      let cursor = startOffset;
      for (const taskId of taskIds) {
        const tid = startAttempt(writer, { unitId, taskId, kind: 'task', role: 'worker', model: 'claude-sonnet-4', baseCommit: rev0.commit });
        finishAttempt(writer, tid, { status: 'passed', resultCommit: commitChar.repeat(40), summary: `Completed ${taskId}`, usage: { input: 14000, output: 1800, cost: 0.068 }, durationMs: 8_500 });
        setAttemptWindow.run(baseTime + cursor, baseTime + cursor + 8_500, 8_500, tid);
        updateTask(writer, taskId, { status: 'done', baseCommit: rev0.commit, commitSha: commitChar.repeat(40), attempts: 1 });
        cursor += 9_000;
      }
      updateUnit(writer, unitId, { status: 'done', mergedCommit: commitChar.repeat(40) });
      recordCheckpoint(writer, { name: `unit:${unitId}`, stage: 3, revision: { commit: commitChar.repeat(40), tree: '1'.repeat(40) }, unitId });
    }

    const finCheck1 = startAttempt(writer, { scope: 'finalization', kind: 'check', baseCommit: '9'.repeat(40) });
    finishAttempt(writer, finCheck1, {
      status: 'failed',
      resultCommit: '9'.repeat(40),
      summary: '1 check(s) failed',
      diagnostics: '[oracle (hard, exit 1)]\nFAIL scenario 04_empty_input: expected exit code 0, got 1',
      checks: [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 2_400, output: 'Build succeeded' },
        { name: 'test', passed: true, severity: 'hard', exitCode: 0, durationMs: 3_100, output: '24 passed; 0 failed' },
        { name: 'lint', passed: true, severity: 'advisory', exitCode: 0, durationMs: 1_200, output: '0 warnings' },
        { name: 'oracle', passed: false, severity: 'hard', exitCode: 1, durationMs: 14_800, output: 'PASS 01_basic_parse\nPASS 02_snapshot\nPASS 03_encode_decode\nFAIL 04_empty_input: expected exit 0, got 1' },
      ],
      durationMs: 21_500,
    });
    setAttemptWindow.run(baseTime + 150_000, baseTime + 171_500, 21_500, finCheck1);

    const finRepair1 = startAttempt(writer, { scope: 'finalization', kind: 'repair', role: 'worker', model: 'claude-sonnet-4', baseCommit: '9'.repeat(40) });
    finishAttempt(writer, finRepair1, {
      status: 'passed',
      resultCommit: '8'.repeat(40),
      summary: 'Handled empty argv input in CLI entrypoint without throwing',
      usage: { input: 19500, output: 2100, cost: 0.091 },
      durationMs: 16_200,
    });
    setAttemptWindow.run(baseTime + 172_500, baseTime + 188_700, 16_200, finRepair1);

    const finCheck2 = startAttempt(writer, { scope: 'finalization', kind: 'check', baseCommit: '8'.repeat(40) });
    finishAttempt(writer, finCheck2, {
      status: 'passed',
      resultCommit: '8'.repeat(40),
      summary: 'Checks passed',
      checks: [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 2_100, output: 'Build succeeded' },
        { name: 'test', passed: true, severity: 'hard', exitCode: 0, durationMs: 2_900, output: '25 passed; 0 failed' },
        { name: 'lint', passed: true, severity: 'advisory', exitCode: 0, durationMs: 1_100, output: '0 warnings' },
        { name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 14_200, output: 'PASS 01..04 (all 4 oracle scenarios passed)' },
      ],
      durationMs: 20_300,
    });
    setAttemptWindow.run(baseTime + 189_500, baseTime + 209_800, 20_300, finCheck2);

    const finReview1 = startAttempt(writer, { scope: 'finalization', kind: 'review', role: 'reviewer', model: 'claude-sonnet-4', baseCommit: '8'.repeat(40) });
    finishAttempt(writer, finReview1, {
      status: 'passed',
      summary: 'Found 1 blocking issue in storage persistence',
      findings: [
        { id: 'ws-1', severity: 'major', paths: ['out/storage/engine.js'], message: 'Ensure directory exists before writing snapshot file' },
        { id: 'ws-2', severity: 'minor', paths: ['out/cli/main.js'], message: 'Prefer const for immutable runtime reference' },
      ],
      usage: { input: 17400, output: 1200, cost: 0.072 },
      durationMs: 11_600,
    });
    setAttemptWindow.run(baseTime + 210_500, baseTime + 222_100, 11_600, finReview1);

    const finFix1 = startAttempt(writer, { scope: 'finalization', kind: 'repair', role: 'worker', model: 'claude-sonnet-4', baseCommit: '8'.repeat(40) });
    finishAttempt(writer, finFix1, {
      status: 'passed',
      resultCommit: '7'.repeat(40),
      summary: 'Created parent directory recursively before persisting snapshot',
      usage: { input: 15800, output: 1500, cost: 0.070 },
      durationMs: 10_400,
    });
    setAttemptWindow.run(baseTime + 223_000, baseTime + 233_400, 10_400, finFix1);

    const finCheck3 = startAttempt(writer, { scope: 'finalization', kind: 'check', baseCommit: '7'.repeat(40) });
    finishAttempt(writer, finCheck3, {
      status: 'passed',
      resultCommit: '7'.repeat(40),
      summary: 'Checks passed',
      checks: [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 2_000, output: 'Build succeeded' },
        { name: 'test', passed: true, severity: 'hard', exitCode: 0, durationMs: 2_800, output: '26 passed; 0 failed' },
        { name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 13_900, output: 'PASS 01..04 (all 4 oracle scenarios passed)' },
      ],
      durationMs: 18_700,
    });
    setAttemptWindow.run(baseTime + 234_000, baseTime + 252_700, 18_700, finCheck3);

    const finReview2 = startAttempt(writer, { scope: 'finalization', kind: 'review', role: 'reviewer', model: 'claude-sonnet-4', baseCommit: '7'.repeat(40) });
    finishAttempt(writer, finReview2, {
      status: 'passed',
      summary: 'Workspace review passed with 0 blocking findings',
      usage: { input: 13200, output: 600, cost: 0.049 },
      durationMs: 6_800,
    });
    setAttemptWindow.run(baseTime + 253_000, baseTime + 259_800, 6_800, finReview2);

    const finalRev = { commit: '7'.repeat(40), tree: '1'.repeat(40) };
    setRunHead(writer, finalRev, 'completed');
    recordCheckpoint(writer, { name: 'final', stage: 4, revision: finalRev });
    recordEvent(db, { kind: 'checkpoint', target: 'final', toCommit: finalRev.commit });
    finish(writer, 'completed');
  } finally {
    db.close();
  }
}

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid --port value: ${raw} (expected integer 0..65535)`);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port value: ${raw} (expected integer 0..65535)`);
  }
  return port;
}

function openBrowser(url: string) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  const child = spawn(command, [url], { detached: true, stdio: 'ignore' });
  child.once('error', error => console.error(error.message));
  child.unref();
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string', default: '.cache/visualize-demo' },
      port: { type: 'string', default: '4173' },
      open: { type: 'boolean', default: false },
      'seed-only': { type: 'boolean', default: false },
    },
  });
  const port = parsePort(values.port);
  const outDir = resolve(values.out);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const runDbPath = join(outDir, 'run.db');
  const loreDbPath = join(outDir, 'lore.db');
  const demoSourceDir = join(outDir, 'source');
  await seedLoreDb(loreDbPath, demoSourceDir);
  seedRunDb(runDbPath, outDir);
  const overview = readLoreOverview(loreDbPath, ENTRY_POINTS);
  if (!overview) throw new Error(`Failed to read seeded lore.db at ${loreDbPath}`);

  writeFileSync(join(outDir, 'migration.config.json'), JSON.stringify({
    name: 'visualize-demo',
    stateDir: '.',
    source: { path: './source', languages: ['typescript'], entryPoints: ENTRY_POINTS },
    target: { path: './out', language: 'javascript' },
  }, null, 2));

  if (values['seed-only']) return;
  const server = await serve(runDbPath, port, {
    entryPoints: ENTRY_POINTS,
    hasOracle: true,
    reviewMode: 'unit',
  });
  const address = server.address();
  const url = address && typeof address === 'object' ? `http://127.0.0.1:${address.port}` : `http://127.0.0.1:${port}`;
  console.log(`Visualizer live at ${url}`);
  if (values.open) openBrowser(url);
  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

await main();
