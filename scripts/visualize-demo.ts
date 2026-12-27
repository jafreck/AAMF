import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openDb, setLoreMeta } from '@jafreck/lore';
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

interface DemoSymbol {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  signature?: string;
}

interface DemoFile {
  path: string;
  lines: number;
  language: string;
  symbols: DemoSymbol[];
}

const FILES: DemoFile[] = [
  {
    path: 'src/cli/main.ts',
    lines: 64,
    language: 'typescript',
    symbols: [
      { name: 'main', kind: 'function', startLine: 8, endLine: 44, signature: 'function main(argv: string[]): Promise<number>' },
      { name: 'printHelp', kind: 'function', startLine: 46, endLine: 62, signature: 'function printHelp(): void' },
    ],
  },
  {
    path: 'src/core/runtime.ts',
    lines: 120,
    language: 'typescript',
    symbols: [
      { name: 'createRuntime', kind: 'function', startLine: 10, endLine: 68, signature: 'function createRuntime(cfg: RuntimeConfig): Runtime' },
      { name: 'RuntimeConfig', kind: 'interface', startLine: 70, endLine: 92, signature: 'interface RuntimeConfig' },
      { name: 'runPipeline', kind: 'function', startLine: 94, endLine: 118, signature: 'function runPipeline(rt: Runtime): Result' },
    ],
  },
  {
    path: 'src/core/codec.ts',
    lines: 96,
    language: 'typescript',
    symbols: [
      { name: 'encode', kind: 'function', startLine: 6, endLine: 46, signature: 'function encode(value: AstNode): Uint8Array' },
      { name: 'decode', kind: 'function', startLine: 48, endLine: 90, signature: 'function decode(bytes: Uint8Array): AstNode' },
    ],
  },
  {
    path: 'src/parser/lexer.ts',
    lines: 120,
    language: 'typescript',
    symbols: [
      { name: 'tokenize', kind: 'function', startLine: 5, endLine: 84, signature: 'function tokenize(input: string): Token[]' },
      { name: 'Token', kind: 'interface', startLine: 86, endLine: 118, signature: 'interface Token' },
    ],
  },
  {
    path: 'src/parser/ast.ts',
    lines: 115,
    language: 'typescript',
    symbols: [
      { name: 'AstNode', kind: 'interface', startLine: 3, endLine: 38, signature: 'interface AstNode' },
      { name: 'buildNode', kind: 'function', startLine: 40, endLine: 113, signature: 'function buildNode(tok: Token): AstNode' },
    ],
  },
  {
    path: 'src/parser/parse.ts',
    lines: 104,
    language: 'typescript',
    symbols: [
      { name: 'parseSource', kind: 'function', startLine: 8, endLine: 100, signature: 'function parseSource(text: string): AstNode' },
    ],
  },
  {
    path: 'src/storage/engine.ts',
    lines: 132,
    language: 'typescript',
    symbols: [
      { name: 'openStore', kind: 'function', startLine: 12, endLine: 76, signature: 'function openStore(path: string): Store' },
      { name: 'persistSnapshot', kind: 'function', startLine: 78, endLine: 128, signature: 'function persistSnapshot(store: Store, node: AstNode): void' },
    ],
  },
];

const ENTRY_POINTS = ['src/cli/main.ts'];

const CALLS: { from: string; caller: string; to: string; callee: string; line: number }[] = [
  { from: 'src/cli/main.ts', caller: 'main', to: 'src/core/runtime.ts', callee: 'createRuntime', line: 18 },
  { from: 'src/cli/main.ts', caller: 'main', to: 'src/core/runtime.ts', callee: 'runPipeline', line: 24 },
  { from: 'src/core/runtime.ts', caller: 'runPipeline', to: 'src/parser/parse.ts', callee: 'parseSource', line: 98 },
  { from: 'src/core/runtime.ts', caller: 'runPipeline', to: 'src/core/codec.ts', callee: 'encode', line: 104 },
  { from: 'src/core/runtime.ts', caller: 'runPipeline', to: 'src/storage/engine.ts', callee: 'persistSnapshot', line: 112 },
  { from: 'src/parser/parse.ts', caller: 'parseSource', to: 'src/parser/lexer.ts', callee: 'tokenize', line: 22 },
  { from: 'src/parser/parse.ts', caller: 'parseSource', to: 'src/parser/ast.ts', callee: 'buildNode', line: 45 },
];

function seedLoreDb(dbPath: string, demoRoot: string) {
  const loreDb = openDb(dbPath);
  try {
    loreDb.prepare("INSERT INTO baseline_generations(branch, generation) VALUES('main', 1)").run();
    loreDb.prepare("INSERT INTO index_runs(mode, root_dir, branch, layer, generation, started_at, status, config_json) VALUES('full', ?, 'main', 'baseline', 1, 1, 'completed', '{}')").run(demoRoot);
    const fileIds = new Map<string, number>();
    const symbolIds = new Map<string, number>();
    const insertFile = loreDb.prepare("INSERT INTO files(path, branch, layer, generation, language, size_bytes, last_hash, source, indexed_at) VALUES(?, 'main', 'baseline', 1, ?, ?, ?, 'scip', 1)");
    const insertSymbol = loreDb.prepare("INSERT INTO symbols(file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation) VALUES(?, ?, ?, ?, ?, ?, 1, 'baseline', 1)");
    for (const [index, file] of FILES.entries()) {
      const fId = Number(insertFile.run(join(demoRoot, file.path), file.language, file.lines * 36, `hash-${index}`).lastInsertRowid);
      fileIds.set(file.path, fId);
      for (const sym of file.symbols) {
        const sId = Number(insertSymbol.run(fId, sym.name, sym.kind, sym.startLine - 1, sym.endLine - 1, sym.signature ?? null).lastInsertRowid);
        symbolIds.set(`${file.path}#${sym.name}`, sId);
      }
    }
    const insertCall = loreDb.prepare("INSERT INTO symbol_refs(file_id, caller_id, callee_name, callee_id, call_line, call_kind, resolution_method, layer, generation) VALUES(?, ?, ?, ?, ?, 'call', 'scip_definition', 'baseline', 1)");
    for (const call of CALLS) {
      insertCall.run(
        fileIds.get(call.from)!,
        symbolIds.get(`${call.from}#${call.caller}`)!,
        call.callee,
        symbolIds.get(`${call.to}#${call.callee}`)!,
        call.line - 1,
      );
    }
    setLoreMeta(loreDb, 'aamf:entryPoints', JSON.stringify(ENTRY_POINTS));
    setLoreMeta(loreDb, 'aamf:lines', JSON.stringify(Object.fromEntries(FILES.map(file => [file.path, file.lines]))));
    loreDb.pragma('wal_checkpoint(TRUNCATE)');
    loreDb.pragma('journal_mode = DELETE');
  } finally {
    loreDb.close();
  }
}

function seedRunDb(runDbPath: string, outDir: string) {
  const spec = parseConfig({
    name: 'visualize-demo',
    stateDir: outDir,
    source: { path: outDir, languages: ['typescript'] },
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
    recordEvent(db, { kind: 'undo', target: 'task:t-parser-parse', fromCommit: 'c'.repeat(40), toCommit: 'b'.repeat(40), archiveRef: 'refs/aamf/demo/archive/undo-1' });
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
  seedLoreDb(loreDbPath, outDir);
  seedRunDb(runDbPath, outDir);
  const overview = readLoreOverview(loreDbPath);
  if (!overview) throw new Error(`Failed to read seeded lore.db at ${loreDbPath}`);

  writeFileSync(join(outDir, 'migration.config.json'), JSON.stringify({
    name: 'visualize-demo',
    stateDir: '.',
    source: { path: '.', languages: ['typescript'] },
    target: { path: './out', language: 'javascript' },
  }, null, 2));

  if (values['seed-only']) return;
  const server = await serve(runDbPath, port);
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
