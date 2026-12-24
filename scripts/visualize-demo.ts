import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openDb, setLoreMeta } from '@jafreck/lore';
import { proposal } from '../src/contracts.ts';
import { readLoreOverview } from '../src/knowledge/index.ts';
import { seamId, symbolId } from '../src/knowledge/plan.ts';
import { html } from '../src/observability/page.ts';
import { serve } from '../src/observability/server.ts';
import { accept } from '../src/state/accept.ts';
import { claim, open, write } from '../src/state/schema.ts';
import { begin, recordCandidate } from '../src/state/work.ts';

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

const DEMO_ROOT = '/demo/project';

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
  {
    path: 'src/util/format.ts',
    lines: 34,
    language: 'typescript',
    symbols: [
      { name: 'formatDuration', kind: 'function', startLine: 2, endLine: 30, signature: 'function formatDuration(ms: number): string' },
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
  { from: 'src/parser/lexer.ts', caller: 'tokenize', to: 'src/parser/ast.ts', callee: 'buildNode', line: 39 },
  { from: 'src/parser/ast.ts', caller: 'buildNode', to: 'src/parser/lexer.ts', callee: 'tokenize', line: 54 },
  { from: 'src/storage/engine.ts', caller: 'persistSnapshot', to: 'src/core/codec.ts', callee: 'decode', line: 92 },
  { from: 'src/storage/engine.ts', caller: 'openStore', to: 'src/core/runtime.ts', callee: 'createRuntime', line: 41 },
];

const TYPES: { from: string; symbol: string; to: string; typeName: string; line: number }[] = [
  { from: 'src/cli/main.ts', symbol: 'main', to: 'src/core/runtime.ts', typeName: 'RuntimeConfig', line: 12 },
  { from: 'src/parser/ast.ts', symbol: 'buildNode', to: 'src/parser/lexer.ts', typeName: 'Token', line: 36 },
  { from: 'src/core/codec.ts', symbol: 'encode', to: 'src/parser/ast.ts', typeName: 'AstNode', line: 6 },
  { from: 'src/storage/engine.ts', symbol: 'persistSnapshot', to: 'src/parser/ast.ts', typeName: 'AstNode', line: 78 },
];

const UNRESOLVED: { from: string; caller: string; callee: string; line: number }[] = [
  { from: 'src/core/runtime.ts', caller: 'createRuntime', callee: 'loadExternalPlugin', line: 34 },
  { from: 'src/storage/engine.ts', caller: 'openStore', callee: 'fsyncNative', line: 52 },
  { from: 'src/storage/engine.ts', caller: 'persistSnapshot', callee: 'zlibCompress', line: 108 },
];

function symId(file: string, name: string) {
  const entry = FILES.find(item => item.path === file);
  const sym = entry?.symbols.find(item => item.name === name);
  if (!sym) throw new Error(`Unknown demo symbol: ${file}#${name}`);
  return symbolId(file, { kind: sym.kind, name: sym.name, signature: sym.signature ?? null, startLine: sym.startLine });
}

function seedLoreDb(dbPath: string) {
  const loreDb = openDb(dbPath);
  try {
    loreDb.prepare(`INSERT INTO baseline_generations(branch, generation) VALUES('main', 1)`).run();
    loreDb.prepare(`INSERT INTO index_runs(mode, root_dir, branch, layer, generation, started_at, status, config_json)
      VALUES('full', ?, 'main', 'baseline', 1, 1, 'completed', '{}')`).run(DEMO_ROOT);

    const fileIds = new Map<string, number>();
    const symbolIds = new Map<string, number>();
    const insertFile = loreDb.prepare(`INSERT INTO files(path, branch, layer, generation, language, size_bytes, last_hash, source, indexed_at)
      VALUES(?, 'main', 'baseline', 1, ?, ?, ?, 'scip', 1)`);
    const insertSymbol = loreDb.prepare(`INSERT INTO symbols(file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
      VALUES(?, ?, ?, ?, ?, ?, 1, 'baseline', 1)`);

    for (const [index, file] of FILES.entries()) {
      const fId = Number(insertFile.run(join(DEMO_ROOT, file.path), file.language, file.lines * 36, `hash-${index}`).lastInsertRowid);
      fileIds.set(file.path, fId);
      for (const sym of file.symbols) {
        const sId = Number(insertSymbol.run(fId, sym.name, sym.kind, sym.startLine - 1, sym.endLine - 1, sym.signature ?? null).lastInsertRowid);
        symbolIds.set(`${file.path}#${sym.name}`, sId);
      }
    }

    const insertCall = loreDb.prepare(`INSERT INTO symbol_refs(file_id, caller_id, callee_name, callee_id, call_line, call_kind, resolution_method, layer, generation)
      VALUES(?, ?, ?, ?, ?, 'call', ?, 'baseline', 1)`);
    for (const call of CALLS) {
      insertCall.run(
        fileIds.get(call.from)!,
        symbolIds.get(`${call.from}#${call.caller}`)!,
        call.callee,
        symbolIds.get(`${call.to}#${call.callee}`)!,
        call.line - 1,
        'scip_definition',
      );
    }
    for (const missing of UNRESOLVED) {
      insertCall.run(
        fileIds.get(missing.from)!,
        symbolIds.get(`${missing.from}#${missing.caller}`)!,
        missing.callee,
        null,
        missing.line - 1,
        'unresolved',
      );
    }

    const insertType = loreDb.prepare(`INSERT INTO type_refs(file_id, symbol_id, type_id, type_name, type_name_bare, ref_kind, ref_line, resolution_method, layer, generation)
      VALUES(?, ?, ?, ?, ?, 'annotation', ?, 'scip_definition', 'baseline', 1)`);
    for (const ref of TYPES) {
      insertType.run(
        fileIds.get(ref.from)!,
        symbolIds.get(`${ref.from}#${ref.symbol}`)!,
        symbolIds.get(`${ref.to}#${ref.typeName}`)!,
        ref.typeName,
        ref.typeName,
        ref.line - 1,
      );
    }

    setLoreMeta(loreDb, 'aamf:entryPoints', JSON.stringify(ENTRY_POINTS));
    setLoreMeta(loreDb, 'aamf:lines', JSON.stringify(Object.fromEntries(FILES.map(file => [file.path, file.lines]))));
    setLoreMeta(loreDb, 'aamf:maxLinesPerModule', '110');
    loreDb.pragma('wal_checkpoint(TRUNCATE)');
    loreDb.pragma('journal_mode = DELETE');
  } finally {
    loreDb.close();
  }
}

function seedRunDb(runDbPath: string) {
  const brokenSeam = seamId({ from: 'src/storage/engine.ts', to: 'src/core/runtime.ts', kind: 'call', name: 'createRuntime' });
  const planDef = proposal.parse({
    architecture: 'Modular runtime separating CLI, parser, codec/core, and storage units.',
    obligations: [
      { id: 'cli-exit', description: 'CLI returns non-zero exit code on invalid input' },
      { id: 'roundtrip', description: 'encode/decode round-trips all AST nodes faithfully' },
      { id: 'break-cycle', description: 'Storage accepts a factory interface instead of importing createRuntime' },
      { id: 'parser-errors', description: 'Parser reports line/column diagnostics for syntax errors' },
    ],
    finalization: { tests: ['tests/e2e.test.ts'], documentation: ['README.md'] },
    fileMappings: {
      'src/cli/main.ts': 'out/cli/main.js',
      'src/core/runtime.ts': 'out/core/runtime.js',
      'src/parser/lexer.ts': 'out/parser/lexer.js',
      'src/parser/ast.ts': 'out/parser/ast.js',
      'src/parser/parse.ts': 'out/parser/parse.js',
      'src/storage/engine.ts': 'out/storage/engine.js',
    },
    seamBreaks: [
      { from: 'storage', to: 'core', obligation: 'break-cycle', seams: [brokenSeam] },
    ],
    units: [
      {
        id: 'parser',
        root: 'out/parser',
        contract: 'Tokenizes and parses source text into AST nodes.',
        mode: 'serial',
        dependsOn: [],
        spine: ['out/parser/ast.js'],
        tasks: [
          { id: 't-parser-ast', description: 'Port AST definitions', sources: ['src/parser/ast.ts'], paths: ['out/parser/ast.js'], dependsOn: [], obligations: [] },
          { id: 't-parser-lexer', description: 'Port lexer', sources: ['src/parser/lexer.ts'], paths: ['out/parser/lexer.js'], dependsOn: ['t-parser-ast'], obligations: [] },
          { id: 't-parser-parse', description: 'Port recursive parser', sources: ['src/parser/parse.ts'], paths: ['out/parser/parse.js'], dependsOn: ['t-parser-lexer'], obligations: ['parser-errors'] },
        ],
      },
      {
        id: 'storage',
        root: 'out/storage',
        contract: 'Persists and decodes AST snapshots.',
        mode: 'serial',
        dependsOn: ['parser'],
        spine: [],
        symbolOwnership: {
          'src/core/codec.ts': { symbols: [symId('src/core/codec.ts', 'decode')] },
        },
        tasks: [
          {
            id: 't-storage-decode',
            description: 'Port snapshot decoder',
            sources: ['src/core/codec.ts'],
            paths: ['out/storage/decode.js'],
            dependsOn: [],
            obligations: ['roundtrip'],
            ranges: [{ path: 'src/core/codec.ts', start: 48, end: 90 }],
          },
          {
            id: 't-storage-engine',
            description: 'Port storage engine',
            sources: ['src/storage/engine.ts'],
            paths: ['out/storage/engine.js'],
            dependsOn: ['t-storage-decode'],
            obligations: ['break-cycle'],
          },
        ],
      },
      {
        id: 'core',
        root: 'out/core',
        contract: 'Orchestrates runtime pipeline and AST encoding.',
        mode: 'wide',
        dependsOn: ['parser', 'storage'],
        spine: ['out/core/runtime.js'],
        symbolOwnership: {
          'src/core/codec.ts': { symbols: [symId('src/core/codec.ts', 'encode')], includeRemainder: true },
        },
        tasks: [
          {
            id: 't-core-codec',
            description: 'Port AST encoder',
            sources: ['src/core/codec.ts'],
            paths: ['out/core/encode.js'],
            dependsOn: [],
            obligations: ['roundtrip'],
            ranges: [{ path: 'src/core/codec.ts', start: 1, end: 47 }],
          },
          {
            id: 't-core-runtime',
            description: 'Port runtime orchestration',
            sources: ['src/core/runtime.ts'],
            paths: ['out/core/runtime.js'],
            dependsOn: ['t-core-codec'],
            obligations: [],
          },
        ],
      },
      {
        id: 'cli',
        root: 'out/cli',
        contract: 'Parses argv and drives runtime.',
        mode: 'serial',
        dependsOn: ['core'],
        spine: [],
        tasks: [
          { id: 't-cli-main', description: 'Port CLI entrypoint', sources: ['src/cli/main.ts'], paths: ['out/cli/main.js'], dependsOn: [], obligations: ['cli-exit'] },
        ],
      },
    ],
  });

  const db = open(runDbPath);
  try {
    const baseTime = Date.UTC(2026, 11, 24, 22, 0, 0);
    const writer = claim(db, {});
    const init = begin(writer, { stage: 0, name: 'init', policy: 'init', stream: 'head', scope: [], dependencies: [] });
    recordCandidate(writer, init, { commit: 'c0', tree: 't0' }, { commit: 'c0', tree: 't0' });
    const initDecision = accept(writer, init, {
      disposition: 'administrative',
      boundary: 'init',
      source: { fingerprint: 'demo-src-fp', baseline: null },
    });
    const planWork = begin(writer, {
      stage: 2,
      name: 'skeleton',
      policy: 'scaffold',
      stream: 'head',
      base: initDecision,
      plan: 'plan-demo',
      scope: [],
      dependencies: [],
    });

    write(writer, tx => {
      tx.prepare('INSERT INTO objects VALUES(?,?)').run('c-ast', 't-ast');
      tx.prepare('INSERT INTO objects VALUES(?,?)').run('c-lex', 't-lex');
      tx.prepare('INSERT INTO objects VALUES(?,?)').run('c-parse', 't-parse');
      tx.prepare('INSERT INTO objects VALUES(?,?)').run('c-enc', 't-enc');
      tx.prepare('INSERT INTO objects VALUES(?,?)').run('c-rt', 't-rt');
      tx.prepare('INSERT INTO objects VALUES(?,?)').run('c-eng', 't-eng');
      tx.prepare('INSERT INTO objects VALUES(?,?)').run('c-cli', 't-cli');

      tx.prepare('INSERT INTO plans VALUES(?,?,?,?)').run('plan-demo', 'demo-src-fp', JSON.stringify(planDef), planWork.attempt);
      for (const ob of planDef.obligations) {
        tx.prepare('INSERT INTO obligations VALUES(?,?,?)').run('plan-demo', ob.id, ob.description);
      }

      tx.prepare('INSERT INTO acceptances(id,attempt,disposition,oid,decided,command,request) VALUES(2,?,?,?,?,?,?)')
        .run(planWork.attempt, 'administrative', 'c0', baseTime + 20_000, 'plan', 'req-plan-demo');
      tx.prepare('INSERT INTO applicable VALUES(2)').run();
      tx.prepare('INSERT INTO effects VALUES(2,?)').run('head');
      tx.prepare('INSERT OR REPLACE INTO tips VALUES(?,2)').run('head');
      tx.prepare('UPDATE attempts SET ended=?, outcome=? WHERE id=?').run(baseTime + 20_000, 'accepted', planWork.attempt);

      const session = (tx.prepare('SELECT owner FROM run').get() as { owner: string }).owner;
      const insertWork = tx.prepare('INSERT INTO work VALUES(?,1,3,?,?,2,NULL,?,?,?,?)');
      const insertAttempt = tx.prepare('INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?)');
      const insertAssign = tx.prepare('INSERT INTO assignments VALUES(?,?,?,?,?,?)');
      const insertInv = tx.prepare(`INSERT INTO invocations(id,assignment,started,ended,model,prefix,prompt,input,output,cacheRead,cacheWrite,cost,error,metadata,usage)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)`);
      const insertAcc = tx.prepare('INSERT INTO acceptances(id,attempt,disposition,oid,decided,command,request) VALUES(?,?,?,?,?,?,?)');
      const insertApp = tx.prepare('INSERT INTO applicable VALUES(?)');
      const insertEffect = tx.prepare('INSERT INTO effects VALUES(?,?)');
      const insertCand = tx.prepare('INSERT INTO candidates(attempt,oid,wired) VALUES(?,?,?)');
      const insertVer = tx.prepare(`INSERT INTO verifications(id,attempt,kind,subject,actual,started,ended,audit,profile,unit,assessment)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`);

      let nextAttempt = planWork.attempt + 1;
      let nextAssign = 1;
      let nextAcc = 3;
      let nextVer = 1;

      const records: {
        taskId: string; unitId: string; oid: string; status: 'accepted' | 'failed' | 'running';
        startMs: number; durMs: number; model: string; inTok: number; outTok: number; cost: number;
      }[] = [
        { taskId: 't-parser-ast', unitId: 'parser', oid: 'c-ast', status: 'accepted', startMs: 30_000, durMs: 42_000, model: 'claude-sonnet-4', inTok: 18_400, outTok: 2_300, cost: 0.089 },
        { taskId: 't-parser-lexer', unitId: 'parser', oid: 'c-lex', status: 'accepted', startMs: 75_000, durMs: 51_000, model: 'claude-sonnet-4', inTok: 22_100, outTok: 3_100, cost: 0.112 },
        { taskId: 't-parser-parse', unitId: 'parser', oid: 'c-parse', status: 'failed', startMs: 130_000, durMs: 65_000, model: 'gpt-5.2-codex', inTok: 29_500, outTok: 4_200, cost: 0.145 },
        { taskId: 't-storage-engine', unitId: 'storage', oid: 'c-eng', status: 'accepted', startMs: 45_000, durMs: 58_000, model: 'claude-sonnet-4', inTok: 25_000, outTok: 3_600, cost: 0.128 },
        { taskId: 't-storage-decode', unitId: 'storage', oid: 'c-eng', status: 'running', startMs: 140_000, durMs: 35_000, model: 'gpt-5.2-codex', inTok: 14_200, outTok: 1_900, cost: 0.068 },
        { taskId: 't-core-codec', unitId: 'core', oid: 'c-enc', status: 'accepted', startMs: 80_000, durMs: 44_000, model: 'claude-sonnet-4', inTok: 19_800, outTok: 2_500, cost: 0.097 },
        { taskId: 't-core-runtime', unitId: 'core', oid: 'c-rt', status: 'accepted', startMs: 128_000, durMs: 48_000, model: 'claude-sonnet-4', inTok: 21_300, outTok: 2_900, cost: 0.106 },
        { taskId: 't-cli-main', unitId: 'cli', oid: 'c-cli', status: 'accepted', startMs: 178_000, durMs: 32_000, model: 'claude-sonnet-4', inTok: 13_600, outTok: 1_700, cost: 0.066 },
      ];

      for (const rec of records) {
        const workId = `task:${rec.taskId}`;
        const stream = `unit:${rec.unitId}`;
        const attemptId = nextAttempt++;
        const assignId = nextAssign++;
        const started = baseTime + rec.startMs;
        const ended = rec.status === 'running' ? null : started + rec.durMs;
        insertWork.run(workId, rec.taskId, stream, 'plan-demo', 'workspace', '[]', 'default');
        insertAttempt.run(
          attemptId, workId, session, started, ended,
          rec.status === 'running' ? null : rec.status,
          rec.status === 'failed' ? 'Missing syntax diagnostic line number' : null,
          rec.status === 'accepted' ? rec.oid : null,
        );
        insertAssign.run(
          assignId, attemptId, 'implementer', workId,
          JSON.stringify({ task: rec.taskId }),
          rec.status === 'running' ? null : JSON.stringify({ status: rec.status === 'accepted' ? 'pass' : 'failed', summary: rec.taskId }),
        );
        insertInv.run(
          `inv-${assignId}`, assignId, started + 500, ended === null ? null : ended - 500,
          rec.model, 'demo-prefix', 'demo-prompt', rec.inTok, rec.outTok, 6_000, 1_200, rec.cost,
          rec.status === 'failed' ? 'Assertion failed: expected diagnostic line 14' : null,
        );

        if (rec.status === 'accepted') {
          const accId = nextAcc++;
          const verId = nextVer++;
          insertCand.run(attemptId, rec.oid, rec.oid);
          insertVer.run(verId, attemptId, 'task', rec.oid, rec.oid, ended! - 2_000, ended!, null, 'default', rec.unitId, 'certified');
          insertAcc.run(accId, attemptId, 'retain', rec.oid, ended!, 'task', `req-${rec.taskId}`);
          insertApp.run(accId);
          insertEffect.run(accId, stream);
          if (rec.taskId === 't-cli-main') {
            tx.prepare('INSERT INTO witnesses VALUES(?,?,?,?)').run(accId, 'plan-demo', 'cli-exit', verId);
          }
          if (rec.taskId === 't-storage-engine') {
            tx.prepare('INSERT INTO witnesses VALUES(?,?,?,?)').run(accId, 'plan-demo', 'break-cycle', verId);
          }
        } else if (rec.status === 'failed') {
          tx.prepare('INSERT INTO findings(id,attempt,code,message,paths,obligations,severity) VALUES(?,?,?,?,?,?,?)')
            .run(1, attemptId, 'PARSE_DIAG_LINE', 'Missing line number on unexpected token error', '["out/parser/parse.js"]', '["parser-errors"]', 'major');
        }
      }
    });
  } finally {
    db.close();
  }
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
      html: { type: 'string' },
      open: { type: 'boolean', default: false },
      'seed-only': { type: 'boolean', default: false },
    },
  });

  const outDir = resolve(values.out);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const runDbPath = join(outDir, 'run.db');
  const loreDbPath = join(outDir, 'lore.db');
  seedLoreDb(loreDbPath);
  seedRunDb(runDbPath);

  const overview = readLoreOverview(loreDbPath);
  if (!overview) throw new Error(`Failed to read seeded lore.db at ${loreDbPath}`);

  const configPath = join(outDir, 'migration.config.json');
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    projectName: 'visualize-demo',
    source: { path: '.', language: 'typescript' },
    target: { outputPath: './out', language: 'javascript' },
    agents: { runtime: 'replay' },
    pipeline: { stateDir: '.' },
  }, null, 2));

  console.log(`Seeded demo visualization data in ${outDir}`);
  console.log(`  run.db:  ${runDbPath}`);
  console.log(`  lore.db: ${loreDbPath} (${Object.keys(overview.files).length} files, ${overview.seams.length} seams, ${overview.cycles.length} cycle)`);
  console.log(`  config:  ${configPath}`);

  if (values.html) {
    const target = resolve(values.html);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, html(runDbPath));
    console.log(`Wrote static HTML export to ${target}`);
    return;
  }

  if (values['seed-only']) return;

  const port = Number(values.port);
  const server = await serve(runDbPath, Number.isFinite(port) ? port : 0);
  const address = server.address();
  const url = address && typeof address === 'object' ? `http://127.0.0.1:${address.port}` : `http://127.0.0.1:${port}`;
  console.log(`Visualizer live at ${url}  (Lore view: ${url}/#lore=index | Mapping: ${url}/#lore=mapping)`);
  if (values.open) openBrowser(url);

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

await main();
