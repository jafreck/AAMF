import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { indexCodebase } from '@jafreck/lore';
import { parseConfig } from '../src/config.ts';
import { planSchema } from '../src/contracts.ts';
import { readLoreClusterGraph } from '../src/knowledge/index.ts';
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
    const baseTime = Date.now() - 120_000;

    setSourceBinding(writer, { fingerprint: 'demo-fp', manifest: null });
    setRunHead(writer, rev0, 'running');
    recordCheckpoint(writer, { name: 'init', stage: 0, revision: rev0 });
    savePlan(writer, planDef);
    recordCheckpoint(writer, { name: 'plan', stage: 1, revision: rev0 });
    recordCheckpoint(writer, { name: 'skeleton', stage: 2, revision: rev0 });
    addGuidance(db, { scope: 'global', body: 'Use strict ESM and zero external packages', origin: 'config' });
    addGuidance(db, { scope: 'unit', targetId: 'parser', body: 'Include line/column diagnostics in syntax errors', origin: 'operator' });

    const a1 = startAttempt(writer, { unitId: 'parser', taskId: 't-parser-ast', kind: 'task', role: 'worker', model: 'claude-sonnet-4', baseCommit: rev0.commit });
    finishAttempt(writer, a1, { status: 'passed', resultCommit: 'a'.repeat(40), summary: 'Ported AST', usage: { input: 18400, output: 2300, cost: 0.089 }, durationMs: 14_200 });
    setAttemptWindow.run(baseTime, baseTime + 14_200, 14_200, a1);
    updateTask(writer, 't-parser-ast', { status: 'done', baseCommit: rev0.commit, commitSha: 'a'.repeat(40), attempts: 1 });

    const a2 = startAttempt(writer, { unitId: 'parser', taskId: 't-parser-lexer', kind: 'task', role: 'worker', model: 'claude-sonnet-4', baseCommit: 'a'.repeat(40) });
    finishAttempt(writer, a2, { status: 'passed', resultCommit: 'b'.repeat(40), summary: 'Ported lexer', usage: { input: 21600, output: 2800, cost: 0.107 }, durationMs: 18_600 });
    setAttemptWindow.run(baseTime + 15_000, baseTime + 33_600, 18_600, a2);
    updateTask(writer, 't-parser-lexer', { status: 'done', baseCommit: 'a'.repeat(40), commitSha: 'b'.repeat(40), attempts: 1 });

    const a3 = startAttempt(writer, { unitId: 'parser', taskId: 't-parser-parse', kind: 'task', role: 'worker', model: 'claude-sonnet-4', baseCommit: 'b'.repeat(40) });
    finishAttempt(writer, a3, { status: 'passed', resultCommit: 'c'.repeat(40), summary: 'Initial recursive parser implementation', usage: { input: 24100, output: 3150, cost: 0.119 }, durationMs: 22_400 });
    setAttemptWindow.run(baseTime + 34_500, baseTime + 56_900, 22_400, a3);

    const a4 = startAttempt(writer, { unitId: 'parser', taskId: 't-parser-parse', kind: 'check', baseCommit: 'b'.repeat(40) });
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
    setAttemptWindow.run(baseTime + 57_000, baseTime + 57_620, 620, a4);
    updateTask(writer, 't-parser-parse', { status: 'paused', baseCommit: 'b'.repeat(40), attempts: 2 });
    updateUnit(writer, 'parser', { status: 'paused', repairAttempts: 2 });
    recordEvent(db, { kind: 'undo', target: 'task:t-parser-parse', fromCommit: 'c'.repeat(40), toCommit: 'b'.repeat(40), archiveRef: 'refs/raa/demo/archive/undo-1' });
    finish(writer, 'paused');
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
  const clusterGraph = readLoreClusterGraph(loreDbPath, { entryPoints: ENTRY_POINTS });
  if (!clusterGraph) throw new Error(`Failed to read seeded lore.db at ${loreDbPath}`);

  writeFileSync(join(outDir, 'migration.config.json'), JSON.stringify({
    name: 'visualize-demo',
    stateDir: '.',
    source: { path: './source', languages: ['typescript'], entryPoints: ENTRY_POINTS },
    target: { path: './out', language: 'javascript' },
  }, null, 2));

  if (values['seed-only']) return;
  const server = await serve(runDbPath, port, { entryPoints: ENTRY_POINTS });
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
