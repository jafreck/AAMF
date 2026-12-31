import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { indexCodebase } from '@jafreck/lore';
import { createBackend, type ControlPlane, type ControlStatus } from '../src/backend.ts';
import { parseConfig, type Spec } from '../src/config.ts';
import { planSchema } from '../src/contracts.ts';
import { sanitizeSpecForDisplay } from '../src/observability/control.ts';
import { readLoreCommunityGraph } from '../src/knowledge/index.ts';
import { serve } from '../src/observability/server.ts';
import { claim, finish, open } from '../src/state/schema.ts';
import {
  addGuidance,
  finishAttempt,
  recordCheckpoint,
  savePlan,
  setRunHead,
  setSourceBinding,
  startAttempt,
  updateTask,
  updateUnit,
} from '../src/state/store.ts';
import { openGit } from '../src/workspace/index.ts';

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

const DEMO_TARGETS: Readonly<Record<string, string>> = {
  'out/parser/ast.js': [
    'export function buildNode(tok) {',
    '  return { kind: tok.kind, children: [] };',
    '}',
  ].join('\n') + '\n',
  'out/parser/lexer.js': [
    'export function tokenize(input) {',
    "  return input.split(' ').map(value => ({ kind: 'word', value }));",
    '}',
  ].join('\n') + '\n',
  'out/parser/parse.js': [
    "import { buildNode } from './ast.js';",
    "import { tokenize } from './lexer.js';",
    'export function parseSource(text) {',
    '  const tokens = tokenize(text);',
    "  if (!tokens.length) throw new SyntaxError('Empty input at line 1, col 1');",
    "  return buildNode(tokens[0] ?? { kind: 'empty', value: '' });",
    '}',
  ].join('\n') + '\n',
  'out/storage/engine.js': [
    'export function openStore(path) {',
    '  return { path, last: undefined };',
    '}',
    'export function persistSnapshot(store, node) {',
    '  store.last = node;',
    '}',
  ].join('\n') + '\n',
  'out/core/codec.js': [
    'export function encode(value) {',
    '  return new TextEncoder().encode(JSON.stringify(value));',
    '}',
    'export function decode(bytes) {',
    '  return JSON.parse(new TextDecoder().decode(bytes));',
    '}',
  ].join('\n') + '\n',
  'out/core/runtime.js': [
    "import { parseSource } from '../parser/parse.js';",
    "import { openStore, persistSnapshot } from '../storage/engine.js';",
    "import { encode } from './codec.js';",
    'export function createRuntime(cfg) {',
    '  return { config: cfg };',
    '}',
    'export function runPipeline(rt) {',
    "  const node = parseSource('demo');",
    '  persistSnapshot(openStore(rt.config.storePath), node);',
    '  return encode(node);',
    '}',
  ].join('\n') + '\n',
  'out/cli/main.js': [
    "import { createRuntime, runPipeline } from '../core/runtime.js';",
    'export function printHelp() {}',
    'export function main(argv) {',
    '  if (!argv.length) { printHelp(); return 0; }',
    '  const rt = createRuntime({ storePath: argv[0] });',
    '  return runPipeline(rt).length;',
    '}',
  ].join('\n') + '\n',
};

function writeDemoSources(sourceDir: string): void {
  for (const [relPath, contents] of Object.entries(DEMO_SOURCES)) {
    const dest = join(sourceDir, relPath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, contents, 'utf8');
  }
}

async function seedLoreDb(dbPath: string, sourceDir: string) {
  writeDemoSources(sourceDir);
  await indexCodebase({
    rootDir: sourceDir,
    dbPath,
    respectGitignore: false,
  });
}

async function seedRunDb(runDbPath: string, spec: Spec) {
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
    await using git = await openGit(spec, writer.runId);
    const rev0 = await git.initial();
    let head = rev0;
    const commitFile = async (relPath: string, message: string, unitId: string, taskId?: string) => {
      const base = head;
      const committed = await git.checkout(base, async cwd => {
        const dest = join(cwd, relPath);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, DEMO_TARGETS[relPath]!, 'utf8');
        return git.commitWorktree(cwd, base, message, { unitId, taskId, kind: taskId ? 'task' : 'repair' });
      });
      head = committed.revision;
      return { base, rev: committed.revision };
    };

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
    finishAttempt(writer, aScaf, { status: 'passed', resultCommit: rev0.commit, summary: 'Created compiling target skeleton', usage: { input: 11800, output: 1400, cost: 0.052 }, durationMs: 11_200 });
    setAttemptWindow.run(baseTime + 10_000, baseTime + 21_200, 11_200, aScaf);

    const aScafCheck = startAttempt(writer, { scope: 'setup', kind: 'check', baseCommit: rev0.commit });
    finishAttempt(writer, aScafCheck, {
      status: 'passed',
      resultCommit: rev0.commit,
      summary: 'Checks passed',
      checks: [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 1_800, output: 'Build succeeded' }],
      durationMs: 1_800,
    });
    setAttemptWindow.run(baseTime + 21_500, baseTime + 23_300, 1_800, aScafCheck);
    recordCheckpoint(writer, { name: 'skeleton', stage: 2, revision: rev0 });
    addGuidance(db, { scope: 'global', body: 'Use strict ESM and zero external packages', origin: 'config' });
    addGuidance(db, { scope: 'unit', targetId: 'parser', body: 'Include line/column diagnostics in syntax errors', origin: 'operator' });

    const cAst = await commitFile('out/parser/ast.js', 'Port AST definitions', 'parser', 't-parser-ast');
    const a1 = startAttempt(writer, { unitId: 'parser', taskId: 't-parser-ast', kind: 'task', role: 'worker', model: 'claude-sonnet-4', baseCommit: cAst.base.commit });
    finishAttempt(writer, a1, { status: 'passed', resultCommit: cAst.rev.commit, summary: 'Ported AST', usage: { input: 18400, output: 2300, cost: 0.089 }, durationMs: 14_200 });
    setAttemptWindow.run(baseTime + 24_000, baseTime + 38_200, 14_200, a1);
    updateTask(writer, 't-parser-ast', { status: 'done', baseCommit: cAst.base.commit, commitSha: cAst.rev.commit, attempts: 1 });

    const cLex = await commitFile('out/parser/lexer.js', 'Port lexer', 'parser', 't-parser-lexer');
    const a2 = startAttempt(writer, { unitId: 'parser', taskId: 't-parser-lexer', kind: 'task', role: 'worker', model: 'claude-sonnet-4', baseCommit: cLex.base.commit });
    finishAttempt(writer, a2, { status: 'passed', resultCommit: cLex.rev.commit, summary: 'Ported lexer', usage: { input: 21600, output: 2800, cost: 0.107 }, durationMs: 18_600 });
    setAttemptWindow.run(baseTime + 39_000, baseTime + 57_600, 18_600, a2);
    updateTask(writer, 't-parser-lexer', { status: 'done', baseCommit: cLex.base.commit, commitSha: cLex.rev.commit, attempts: 1 });

    const cParse = await commitFile('out/parser/parse.js', 'Port recursive parser', 'parser', 't-parser-parse');
    const a3 = startAttempt(writer, { unitId: 'parser', taskId: 't-parser-parse', kind: 'task', role: 'worker', model: 'claude-sonnet-4', baseCommit: cParse.base.commit });
    finishAttempt(writer, a3, { status: 'passed', resultCommit: cParse.rev.commit, summary: 'Ported recursive parser', usage: { input: 24100, output: 3150, cost: 0.119 }, durationMs: 22_400 });
    setAttemptWindow.run(baseTime + 58_500, baseTime + 80_900, 22_400, a3);
    updateTask(writer, 't-parser-parse', { status: 'done', baseCommit: cParse.base.commit, commitSha: cParse.rev.commit, attempts: 1 });

    const a4 = startAttempt(writer, { unitId: 'parser', kind: 'check', baseCommit: cParse.rev.commit });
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

    const a5 = startAttempt(writer, { unitId: 'parser', kind: 'repair', role: 'worker', model: 'claude-sonnet-4', baseCommit: cParse.rev.commit });
    finishAttempt(writer, a5, { status: 'passed', resultCommit: cParse.rev.commit, summary: 'Reported line/column diagnostics in parser errors', usage: { input: 16200, output: 1900, cost: 0.077 }, durationMs: 11_400 });
    setAttemptWindow.run(baseTime + 82_200, baseTime + 93_600, 11_400, a5);

    const a6 = startAttempt(writer, { unitId: 'parser', kind: 'check', baseCommit: cParse.rev.commit });
    finishAttempt(writer, a6, {
      status: 'passed',
      resultCommit: cParse.rev.commit,
      summary: 'Checks passed',
      checks: [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 190, output: 'Exit 0' },
        { name: 'test', passed: true, severity: 'hard', exitCode: 0, durationMs: 380, output: '12 passed; 0 failed' },
      ],
      durationMs: 570,
    });
    setAttemptWindow.run(baseTime + 94_000, baseTime + 94_570, 570, a6);

    const a7 = startAttempt(writer, { unitId: 'parser', kind: 'review', role: 'reviewer', model: 'claude-sonnet-4', baseCommit: cParse.rev.commit });
    finishAttempt(writer, a7, {
      status: 'passed',
      summary: 'Clean unit review',
      findings: [{ id: 'p-1', severity: 'minor', paths: ['out/parser/parse.js'], message: 'Helper function could be inlined' }],
      usage: { input: 12100, output: 850, cost: 0.049 },
      durationMs: 7_200,
    });
    setAttemptWindow.run(baseTime + 95_000, baseTime + 102_200, 7_200, a7);
    updateUnit(writer, 'parser', { status: 'done', baseCommit: rev0.commit, mergedCommit: cParse.rev.commit, repairAttempts: 1, reviewRounds: 1 });
    recordCheckpoint(writer, { name: 'unit:parser', stage: 3, revision: cParse.rev, unitId: 'parser' });

    for (const [unitId, tasks, startOffset] of [
      ['storage', [['t-storage-engine', 'out/storage/engine.js']], 103_000],
      ['core', [['t-core-codec', 'out/core/codec.js'], ['t-core-runtime', 'out/core/runtime.js']], 118_000],
      ['cli', [['t-cli-main', 'out/cli/main.js']], 136_000],
    ] as const) {
      let cursor = startOffset;
      const unitBase = head;
      for (const [taskId, relPath] of tasks) {
        const cTask = await commitFile(relPath, `Completed ${taskId}`, unitId, taskId);
        const tid = startAttempt(writer, { unitId, taskId, kind: 'task', role: 'worker', model: 'claude-sonnet-4', baseCommit: cTask.base.commit });
        finishAttempt(writer, tid, { status: 'passed', resultCommit: cTask.rev.commit, summary: `Completed ${taskId}`, usage: { input: 14000, output: 1800, cost: 0.068 }, durationMs: 8_500 });
        setAttemptWindow.run(baseTime + cursor, baseTime + cursor + 8_500, 8_500, tid);
        updateTask(writer, taskId, { status: 'done', baseCommit: cTask.base.commit, commitSha: cTask.rev.commit, attempts: 1 });
        cursor += 9_000;
      }
      updateUnit(writer, unitId, { status: 'done', baseCommit: unitBase.commit, mergedCommit: head.commit });
      recordCheckpoint(writer, { name: `unit:${unitId}`, stage: 3, revision: head, unitId });
    }

    const finCheck1 = startAttempt(writer, { scope: 'finalization', kind: 'check', baseCommit: head.commit });
    finishAttempt(writer, finCheck1, {
      status: 'failed',
      resultCommit: head.commit,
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

    const finRepair1 = startAttempt(writer, { scope: 'finalization', kind: 'repair', role: 'worker', model: 'claude-sonnet-4', baseCommit: head.commit });
    finishAttempt(writer, finRepair1, {
      status: 'passed',
      resultCommit: head.commit,
      summary: 'Handled empty argv input in CLI entrypoint without throwing',
      usage: { input: 19500, output: 2100, cost: 0.091 },
      durationMs: 16_200,
    });
    setAttemptWindow.run(baseTime + 172_500, baseTime + 188_700, 16_200, finRepair1);

    const finCheck2 = startAttempt(writer, { scope: 'finalization', kind: 'check', baseCommit: head.commit });
    finishAttempt(writer, finCheck2, {
      status: 'passed',
      resultCommit: head.commit,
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

    const finReview1 = startAttempt(writer, { scope: 'finalization', kind: 'review', role: 'reviewer', model: 'claude-sonnet-4', baseCommit: head.commit });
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

    const finFix1 = startAttempt(writer, { scope: 'finalization', kind: 'repair', role: 'worker', model: 'claude-sonnet-4', baseCommit: head.commit });
    finishAttempt(writer, finFix1, {
      status: 'passed',
      resultCommit: head.commit,
      summary: 'Created parent directory recursively before persisting snapshot',
      usage: { input: 15800, output: 1500, cost: 0.070 },
      durationMs: 10_400,
    });
    setAttemptWindow.run(baseTime + 223_000, baseTime + 233_400, 10_400, finFix1);

    const finCheck3 = startAttempt(writer, { scope: 'finalization', kind: 'check', baseCommit: head.commit });
    finishAttempt(writer, finCheck3, {
      status: 'passed',
      resultCommit: head.commit,
      summary: 'Checks passed',
      checks: [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 2_000, output: 'Build succeeded' },
        { name: 'test', passed: true, severity: 'hard', exitCode: 0, durationMs: 2_800, output: '26 passed; 0 failed' },
        { name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 13_900, output: 'PASS 01..04 (all 4 oracle scenarios passed)' },
      ],
      durationMs: 18_700,
    });
    setAttemptWindow.run(baseTime + 234_000, baseTime + 252_700, 18_700, finCheck3);

    const finReview2 = startAttempt(writer, { scope: 'finalization', kind: 'review', role: 'reviewer', model: 'claude-sonnet-4', baseCommit: head.commit });
    finishAttempt(writer, finReview2, {
      status: 'passed',
      summary: 'Workspace review passed with 0 blocking findings',
      usage: { input: 13200, output: 600, cost: 0.049 },
      durationMs: 6_800,
    });
    setAttemptWindow.run(baseTime + 253_000, baseTime + 259_800, 6_800, finReview2);

    setRunHead(writer, head, 'completed');
    recordCheckpoint(writer, { name: 'final', stage: 4, revision: head });
    finish(writer, 'completed');
  } finally {
    db.close();
  }
}

function createDemoControl(spec: Spec): ControlPlane {
  const backend = createBackend();
  const status: ControlStatus = { writable: true, managedActive: false, activeAction: null, lastError: null };
  return {
    configSummary: () => ({
      name: spec.name,
      sourcePath: spec.source.path,
      sourceLanguages: spec.source.languages,
      targetPath: spec.target.path,
      targetLanguage: spec.target.language,
      stateDir: spec.stateDir,
      runtime: spec.agents.runtime,
      concurrency: spec.agents.concurrency,
      reviewMode: spec.checks.review,
      lintMode: spec.checks.lint,
      hasOracle: Boolean(spec.target.oracle),
      maxRepairAttempts: spec.budgets.maxRepairAttempts,
      maxReviewRounds: spec.budgets.maxReviewRounds,
      onExhausted: spec.budgets.onExhausted,
    }),
    configDocument: () => ({
      path: null,
      config: sanitizeSpecForDisplay(spec),
    }),
    status: () => status,
    async preflight() {
      return {
        ok: true,
        node: process.version,
        gitVersion: 'git 2.45 (demo)',
        files: Object.keys(DEMO_SOURCES).length,
        indexers: ['typescript'],
        commands: ['node'],
        confinement: 'sandbox-exec',
        agentRuntime: spec.agents.runtime,
      };
    },
    async start() {
      throw new Error('Demo server runs without a live LLM provider; run raa ui -c <config> to start real migrations');
    },
    async resume() {
      throw new Error('Demo run is completed; use Retry on a unit or task to preview DAG invalidation');
    },
    async cancel() {
      return status;
    },
    previewRetry: target => backend.open(spec).previewRetry(target),
    async retry() {
      throw new Error('Demo server runs without a live LLM provider; retry preview and guidance are fully interactive');
    },
    async replan() {
      throw new Error('Demo server runs without a live LLM provider');
    },
    addGuidance: input => backend.open(spec).addGuidance(input),
    setGuidanceActive: (id, active) => backend.open(spec).setGuidanceActive(id, active),
    exportRef: (source, options) => backend.open(spec).export(source, options),
    taskCode: taskId => backend.open(spec).readTaskCode(taskId),
    taskCodeFile: (taskId, side, filePath) => backend.open(spec).readTaskCodeFile(taskId, side, filePath),
  };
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
      setup: { type: 'boolean', default: false },
      'seed-only': { type: 'boolean', default: false },
    },
  });
  const port = parsePort(values.port);
  const outDir = resolve(values.out);
  rmSync(outDir, { recursive: true, force: true });
  const stateDir = join(outDir, 'state');
  const demoSourceDir = join(outDir, 'source');
  mkdirSync(stateDir, { recursive: true });
  const runDbPath = join(stateDir, 'run.db');
  const loreDbPath = join(stateDir, 'lore.db');
  const spec = parseConfig({
    name: 'visualize-demo',
    stateDir,
    source: { path: demoSourceDir, languages: ['typescript'], entryPoints: ENTRY_POINTS },
    target: { path: join(outDir, 'out'), language: 'javascript', oracle: { command: 'true' } },
  }, outDir);

  if (!values.setup) {
    await seedLoreDb(loreDbPath, demoSourceDir);
    await seedRunDb(runDbPath, spec);
    const overview = readLoreCommunityGraph(loreDbPath, { entryPoints: ENTRY_POINTS });
    if (!overview) throw new Error(`Failed to read seeded lore.db at ${loreDbPath}`);
  } else {
    writeDemoSources(demoSourceDir);
  }

  writeFileSync(join(outDir, 'migration.config.json'), JSON.stringify({
    name: 'visualize-demo',
    stateDir: './state',
    source: { path: './source', languages: ['typescript'], entryPoints: ENTRY_POINTS },
    target: { path: './out', language: 'javascript', oracle: { command: 'true' } },
  }, null, 2));

  if (values['seed-only']) return;
  const server = await serve(runDbPath, port, {
    entryPoints: ENTRY_POINTS,
    hasOracle: Boolean(spec.target.oracle),
    reviewMode: 'unit',
    control: createDemoControl(spec),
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
