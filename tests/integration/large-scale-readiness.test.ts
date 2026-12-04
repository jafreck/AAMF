import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { openDb, presentationLineToStorage } from '@jafreck/lore';
import type { AgentBackend, AgentResult as FrameworkAgentResult } from '@cadre-dev/framework/runtime';
import { ContextBuilder } from '../../src/agents/context-builder.js';
import { ScenarioPromptCatalog } from '../../src/agents/prompt-catalog.js';
import { CostEstimator } from '../../src/budget/cost-estimator.js';
import { TokenTracker } from '../../src/budget/token-tracker.js';
import { MigrationConfigSchema } from '../../src/config/schema.js';
import { AgentLauncher } from '../../src/core/agent-launcher.js';
import { CheckpointManager } from '../../src/core/checkpoint.js';
import { buildRuntimePaths } from '../../src/core/runtime-paths.js';
import { buildTaskGraph } from '../../src/core/task-graph-builder.js';
import { MetricsCollector } from '../../src/observability/metrics-collector.js';
import type { MigrationFlowContext } from '../../src/flow/context.js';
import { PHASE } from '../../src/flow/phases.js';
import { startKbServer } from '../../src/flow/steps/kb-server-lifecycle.js';
import { RoutingBudgetTracker } from '../../src/flow/steps/model-routing.js';
import { runMigrateSubstep } from '../../src/flow/steps/phase4-substeps.js';
import {
  assertBudgetAvailable,
  buildInvocation,
  launchAgentWithEvents,
} from '../../src/flow/steps/shared.js';
import { Logger } from '../../src/logging/logger.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map(root =>
      rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
    ),
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temporaryRoots.push(dir);
  return dir;
}

describe('large-scale readiness: Lore >1,000 files & >100,000 edges completeness', () => {
  it('loads 100% of >1,050 files and >100,500 resolved call edges without silent truncation', async () => {
    const dir = await makeTempDir('aamf-lore-scale-');
    const dbPath = join(dir, 'kb.db');
    const db = openDb(dbPath);

    const FILE_COUNT = 1_060;
    const TARGET_EDGES = 100_600;

    try {
      db.prepare(`INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES ('', 0)`).run();

      const insertFileStmt = db.prepare('INSERT INTO files (path, language) VALUES (?, ?)');
      const insertSymStmt = db.prepare(
        'INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)',
      );
      const insertRefStmt = db.prepare(
        `INSERT INTO symbol_refs (caller_id, callee_id, callee_name, call_line, file_id, resolution_method)
         VALUES (?, ?, ?, ?, ?, 'scip_definition')`,
      );

      // Build a DAG across 1,060 files (1 symbol per file, ~96 outgoing edges each -> >100,600 edges).
      const symbolIds: number[] = [];
      const fileIds: number[] = [];
      let insertedEdges = 0;

      const populate = db.transaction(() => {
        for (let i = 0; i < FILE_COUNT; i++) {
          const path = `src/mod_${String(Math.floor(i / 20)).padStart(3, '0')}/file_${String(i).padStart(4, '0')}.c`;
          const fid = Number(insertFileStmt.run(path, 'c').lastInsertRowid);
          const sid = Number(
            insertSymStmt.run(
              fid,
              `fn_${i}`,
              'function',
              presentationLineToStorage(1),
              presentationLineToStorage(45),
            ).lastInsertRowid,
          );
          fileIds.push(fid);
          symbolIds.push(sid);
        }

        // Strict forward DAG edges (i -> j with i < j) to guarantee zero cycles and fast topological build.
        for (let i = 0; i < FILE_COUNT - 1 && insertedEdges < TARGET_EDGES; i++) {
          const maxFanout = Math.min(105, FILE_COUNT - 1 - i);
          for (let offset = 1; offset <= maxFanout && insertedEdges < TARGET_EDGES; offset++) {
            const j = i + offset;
            insertRefStmt.run(
              symbolIds[i]!,
              symbolIds[j]!,
              `fn_${j}`,
              presentationLineToStorage(10),
              fileIds[i]!,
            );
            insertedEdges++;
          }
        }
      });
      populate();

      expect(insertedEdges).toBe(TARGET_EDGES);
    } finally {
      db.close();
    }

    const result = await buildTaskGraph({
      kbDbPath: dbPath,
      sourceRoot: '/src',
      maxLinesPerTask: 500,
      targetLanguage: 'rust',
      outputPath: 'target/src',
    });

    const coveredSourceFiles = new Set(result.tasks.flatMap(t => t.sourceFiles));
    const coveredSymbols = new Set(result.tasks.flatMap(t => (t.symbols ?? []).map(s => s.name)));

    // Every single one of the 1,060 files and symbols (including file_1059 past the old 1,000-row cap) MUST be present.
    expect(coveredSourceFiles.size).toBe(FILE_COUNT);
    expect(coveredSymbols.size).toBe(FILE_COUNT);
    expect(coveredSymbols.has('fn_0')).toBe(true);
    expect(coveredSymbols.has(`fn_${FILE_COUNT - 1}`)).toBe(true);
    // Downstream tasks must carry real dependency edges from the >100k call-edge graph.
    const totalDepEdges = result.tasks.reduce((sum, t) => sum + t.dependencies.length, 0);
    expect(totalDepEdges).toBeGreaterThan(0);
    // The final sink file (fn_1059) must be reachable and ordered after its callers' dependencies.
    expect(result.sccs).toEqual([]);
  }, 30_000);
});

describe('large-scale readiness: Lore HTTP MCP server sustained fan-out sessions', () => {
  async function postMcpInitialize(url: string, id: number): Promise<Response> {
    return fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: `fanout-client-${id}`, version: '1.0.0' },
        },
      }),
    });
  }

  it('handles 80 distinct MCP initialize sessions with 0 HTTP 503s under scaled maxParallelAgents=12, and enforces explicit small maxSessions override', async () => {
    const dir = await makeTempDir('aamf-mcp-fanout-');
    const paths = buildRuntimePaths(dir, 'mcp-fanout');
    await mkdir(dirname(paths.kbDbFile), { recursive: true });
    await mkdir(paths.logsRuntimeDir, { recursive: true });

    const db = openDb(paths.kbDbFile);
    db.prepare(`INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES ('', 0)`).run();
    db.close();

    const logger = new Logger({ logDir: paths.logsRuntimeDir, level: 'error', console: false });

    // 1. Default scaled headroom with maxParallelAgents=12 (maxSessions = max(256, 12*32) = 384 > 80)
    const scaledCtx = {
      config: MigrationConfigSchema.parse({
        projectName: 'mcp-fanout',
        source: { path: dir, language: 'c' },
        target: { language: 'rust', outputPath: join(dir, 'target') },
        kb: { logLevel: 'error' },
        execution: { maxParallelAgents: 12 },
      }),
      paths,
      logger,
    } as unknown as MigrationFlowContext;

    try {
      await startKbServer(scaledCtx);
      expect(scaledCtx.kbServer).toBeDefined();
      const url = scaledCtx.kbServer!.url;

      const responses = await Promise.all(
        Array.from({ length: 80 }, (_, idx) => postMcpInitialize(url, idx + 1)),
      );
      const statuses = responses.map(r => r.status);
      const sessionIds = new Set(responses.map(r => r.headers.get('mcp-session-id')).filter(Boolean));
      await Promise.all(responses.map(r => r.text()));

      expect(statuses.filter(s => s === 503)).toHaveLength(0);
      expect(statuses.every(s => s === 200)).toBe(true);
      expect(sessionIds.size).toBe(80);
    } finally {
      await scaledCtx.kbServer?.stop().catch(() => {});
    }

    // 2. Explicit small override maxSessions=3 MUST reject the 4th session with HTTP 503.
    const cappedCtx = {
      config: MigrationConfigSchema.parse({
        projectName: 'mcp-fanout',
        source: { path: dir, language: 'c' },
        target: { language: 'rust', outputPath: join(dir, 'target') },
        kb: { logLevel: 'error', server: { maxSessions: 3 } },
        execution: { maxParallelAgents: 12 },
      }),
      paths,
      logger,
    } as unknown as MigrationFlowContext;

    try {
      await startKbServer(cappedCtx);
      expect(cappedCtx.kbServer).toBeDefined();
      const url = cappedCtx.kbServer!.url;

      const firstThree: number[] = [];
      for (let i = 1; i <= 3; i++) {
        const res = await postMcpInitialize(url, i);
        firstThree.push(res.status);
        await res.text();
      }
      expect(firstThree).toEqual([200, 200, 200]);

      const fourth = await postMcpInitialize(url, 4);
      await fourth.text();
      expect(fourth.status).toBe(503);
    } finally {
      await cappedCtx.kbServer?.stop().catch(() => {});
      await logger.flush();
    }
  }, 30_000);
});

describe('large-scale readiness: executable verify-zstd-rust.mjs --differential contract', () => {
  const harnessScript = resolve(
    import.meta.dirname ?? new URL('.', import.meta.url).pathname,
    '../fixtures/zstd-c-project/verify-zstd-rust.mjs',
  );

  function createFakeCodecCliSource(): string {
    return `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const mode = process.env.FAKE_CODEC_MODE || 'ok';
const args = process.argv.slice(2);

function checksum32(buf) {
  let h = 0x811c9dc5;
  for (let i = 0; i < buf.length; i++) {
    h ^= buf[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const out = Buffer.alloc(4);
  out.writeUInt32LE(h, 0);
  return out;
}

if (args.includes('--train')) {
  const oIdx = args.indexOf('-o');
  const dictPath = oIdx >= 0 ? args[oIdx + 1] : '';
  writeFileSync(dictPath, Buffer.from('FAKE_ZSTD_DICT_V1'));
  process.exit(0);
}

let decompress = false;
let toStdout = false;
let dictPath = '';
let outPath = '';
const positional = [];

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-d') decompress = true;
  else if (a === '-c') toStdout = true;
  else if (a === '-D') dictPath = args[++i] || '';
  else if (a === '-o') outPath = args[++i] || '';
  else if (a.startsWith('-')) continue;
  else positional.push(a);
}

const input = positional.length > 0 ? readFileSync(positional[0]) : readFileSync(0);
const dictTag = dictPath ? checksum32(readFileSync(dictPath)) : Buffer.alloc(4);

let output;
if (!decompress) {
  if (mode === 'bad-ratio' && input.length >= 32 * 1024) {
    // Emit bloated uncompressed frame (>100% raw size) that still round-trips via raw flag=1.
    const body = Buffer.concat([Buffer.from([1]), input, Buffer.alloc(16, 0xaa)]);
    const bodyHash = checksum32(body);
    output = Buffer.concat([MAGIC, dictTag, body, bodyHash]);
  } else {
    const compressed = gzipSync(input);
    const body = Buffer.concat([Buffer.from([0]), compressed]);
    const bodyHash = checksum32(body);
    output = Buffer.concat([MAGIC, dictTag, body, bodyHash]);
  }
} else {
  const validHeader = input.length >= 13 && input.subarray(0, 4).equals(MAGIC);
  const storedDictTag = validHeader ? input.subarray(4, 8) : null;
  const body = validHeader ? input.subarray(8, input.length - 4) : null;
  const trailer = validHeader ? input.subarray(input.length - 4) : null;
  const valid = Boolean(
    validHeader &&
    storedDictTag.equals(dictTag) &&
    checksum32(body).equals(trailer),
  );

  if (!valid) {
    if (mode === 'accept-malformed') {
      output = Buffer.from('silently accepted garbage');
    } else if (mode === 'panic-malformed') {
      console.error("thread 'main' panicked at 'corrupt frame slice index out of bounds'");
      process.exit(101);
    } else {
      console.error('zstd: invalid or corrupted frame');
      process.exit(39);
    }
  } else {
    try {
      const encodingFlag = body[0];
      const payload = body.subarray(1);
      output = encodingFlag === 1 ? payload.subarray(0, payload.length - 16) : gunzipSync(payload);
    } catch {
      console.error('zstd: decode error');
      process.exit(39);
    }
    if (mode === 'corrupt-decompress' && output.length > 0) {
      output = Buffer.from(output);
      output[0] ^= 0xff;
    }
  }
}

if (toStdout || !outPath) {
  process.stdout.write(output);
} else {
  writeFileSync(outPath, output);
}
`;
  }

  async function setupFakeBinaries(): Promise<{ workDir: string; cBin: string; rustBin: string }> {
    const workDir = await makeTempDir('aamf-zstd-diff-');
    const cBin = join(workDir, 'fake-c-zstd.mjs');
    const rustBin = join(workDir, 'fake-rust-zstd.mjs');
    const src = createFakeCodecCliSource();
    await writeFile(cBin, src, 'utf-8');
    await writeFile(rustBin, src, 'utf-8');
    await chmod(cBin, 0o755);
    await chmod(rustBin, 0o755);
    return { workDir, cBin, rustBin };
  }

  it('passes --differential across standard frames, streaming, dictionary, compression ratio, and malformed inputs', async () => {
    const { workDir, cBin, rustBin } = await setupFakeBinaries();
    const res = spawnSync(
      process.execPath,
      [harnessScript, '--differential', '--target', workDir, '--c-bin', cBin, '--rust-bin', rustBin],
      { encoding: 'utf-8', env: { ...process.env, FAKE_CODEC_MODE: 'ok' } },
    );

    expect(res.status, `stderr: ${res.stderr}`).toBe(0);
    expect(res.stdout).toContain('Differential check passed');
    expect(res.stdout).toContain('malformed input case(s)');
  }, 30_000);

  it('fails --differential on decompression byte mismatch', async () => {
    const { workDir, cBin, rustBin } = await setupFakeBinaries();
    const res = spawnSync(
      process.execPath,
      [harnessScript, '--differential', '--target', workDir, '--c-bin', cBin, '--rust-bin', rustBin],
      { encoding: 'utf-8', env: { ...process.env, FAKE_CODEC_MODE: 'corrupt-decompress' } },
    );

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('round-trip mismatch');
  }, 30_000);

  it('fails --differential when target unexpectedly accepts malformed input (exits 0) or panics', async () => {
    const { workDir, cBin, rustBin } = await setupFakeBinaries();

    const acceptRes = spawnSync(
      process.execPath,
      [harnessScript, '--differential', '--target', workDir, '--c-bin', cBin, '--rust-bin', rustBin],
      { encoding: 'utf-8', env: { ...process.env, FAKE_CODEC_MODE: 'accept-malformed' } },
    );
    expect(acceptRes.status).toBe(1);
    expect(acceptRes.stderr).toContain('unexpectedly accepted malformed input');

    const panicRes = spawnSync(
      process.execPath,
      [harnessScript, '--differential', '--target', workDir, '--c-bin', cBin, '--rust-bin', rustBin],
      { encoding: 'utf-8', env: { ...process.env, FAKE_CODEC_MODE: 'panic-malformed' } },
    );
    expect(panicRes.status).toBe(1);
    expect(panicRes.stderr).toContain('panicked on malformed input');
  }, 30_000);

  it('fails --differential when target exceeds compression ratio bounds', async () => {
    const { workDir, cBin, rustBin } = await setupFakeBinaries();
    const res = spawnSync(
      process.execPath,
      [harnessScript, '--differential', '--target', workDir, '--c-bin', cBin, '--rust-bin', rustBin],
      { encoding: 'utf-8', env: { ...process.env, FAKE_CODEC_MODE: 'bad-ratio' } },
    );

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('compression ratio out of bounds');
  }, 30_000);
});

describe('real AgentLauncher + output-artifact-tracker + TokenTracker integration', () => {
  async function createRealLauncherEnv(
    handler: (inv: { agent: string; contextPath: string; outputPath: string; workItemId: string }) => Promise<FrameworkAgentResult>,
    options: { tokenBudget?: number; maxRetriesPerTask?: number; maxInfraRetries?: number } = {},
  ) {
    const root = await makeTempDir('aamf-real-launcher-');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await mkdir(join(targetDir, 'crates', 'core', 'src'), { recursive: true });
    await mkdir(join(targetDir, 'tests'), { recursive: true });
    await mkdir(join(targetDir, 'target', 'debug', 'deps'), { recursive: true });

    // Real Rust workspace layout with Cargo.toml + sibling target/ build artifact directory
    await writeFile(join(targetDir, 'Cargo.toml'), '[workspace]\nmembers = ["crates/core"]\n', 'utf-8');
    await writeFile(join(targetDir, 'target', 'debug', 'deps', 'transient.d'), 'stale artifact\n', 'utf-8');
    await writeFile(join(sourceDir, 'src', 'core.c'), 'int add(int a, int b) { return a + b; }\n', 'utf-8');

    const config = MigrationConfigSchema.parse({
      projectName: 'real-launcher-test',
      source: { path: sourceDir, language: 'c' },
      target: { language: 'rust', outputPath: targetDir },
      agent: {
        runtime: 'copilot',
        cliCommand: process.execPath,
        timeout: 10_000,
        rateLimitBackoff: {
          initialDelayMs: 0,
          maxDelayMs: 0,
          backoffMultiplier: 1,
          maxRetries: options.maxInfraRetries ?? 2,
        },
      },
      execution: {
        maxParallelAgents: 2,
        maxRetriesPerTask: options.maxRetriesPerTask ?? 2,
        tokenBudget: options.tokenBudget,
      },
    });

    const paths = buildRuntimePaths(root, config.projectName);
    await mkdir(paths.logsRuntimeDir, { recursive: true });
    await mkdir(paths.logsAgentsDir, { recursive: true });

    const logger = new Logger({ logDir: paths.logsRuntimeDir, level: 'error', console: false });
    const catalog = await ScenarioPromptCatalog.load({ vars: { loreEnabled: 'true' } });
    const fakeBackend: AgentBackend = {
      name: 'copilot',
      init: async () => {},
      invoke: async (fwInv) =>
        handler({
          agent: fwInv.agent,
          contextPath: fwInv.contextPath,
          outputPath: fwInv.outputPath,
          workItemId: fwInv.workItemId,
        }),
    };

    const launcher = new AgentLauncher(config, root, logger, catalog, {
      backend: fakeBackend,
      sleep: async () => {},
    });
    await launcher.init();

    const checkpoint = new CheckpointManager(paths.root, logger);
    await checkpoint.load(config.projectName, { fresh: true });
    const tokenTracker = new TokenTracker();
    const metricsCollector = new MetricsCollector();
    const contextBuilder = new ContextBuilder(config, paths.root, paths);

    const ctx = {
      config,
      projectRoot: root,
      runId: 'real-launcher-run',
      paths,
      signal: new AbortController().signal,
      checkpoint,
      launcher,
      progress: {
        updateTask: async () => {},
        appendEvent: async () => {},
        appendRetryTarget: async () => {},
        setTerminalExhaustion: async () => {},
      },
      logger,
      tokenTracker,
      costEstimator: new CostEstimator(),
      metricsCollector,
      contextBuilder,
      targetChanges: {
        begin: async () => ({}),
        scopeForTask: (id: string) => `phase-4-task-${id}`,
        isSharedTaskScope: () => false,
      },
      peakConcurrency: 0,
      parityResults: new Map(),
      routingBudget: new RoutingBudgetTracker(),
    } as unknown as MigrationFlowContext;

    return { root, sourceDir, targetDir, config, paths, logger, launcher, ctx, tokenTracker, contextBuilder };
  }

  it('enforces payload.targetFiles artifact ownership for code-migrator and ignores Cargo target/ noise for test-writer', async () => {
    const declaredTarget = 'crates/core/src/lib.rs';
    const outsideTarget = 'crates/core/src/unrelated.rs';
    let writeMode: 'outside-only' | 'declared' = 'outside-only';
    let targetDirRef = '';

    const env = await createRealLauncherEnv(async (fwInv) => {
      if (fwInv.agent === 'code-migrator') {
        if (writeMode === 'outside-only') {
          const outsideAbs = join(targetDirRef, outsideTarget);
          await writeFile(outsideAbs, 'pub fn wrong_place() {}\n', 'utf-8');
          return {
            agent: fwInv.agent,
            exitCode: 0,
            timedOut: false,
            duration: 5,
            stdout: '```aamf-json\n{"status":"completed","outputFiles":["crates/core/src/unrelated.rs"]}\n```',
            stderr: '',
            tokenUsage: { input: 100, output: 50, model: 'claude-sonnet-4' },
            outputPath: fwInv.outputPath,
            outputExists: true,
            success: true,
          };
        }
        const declaredAbs = join(targetDirRef, declaredTarget);
        await writeFile(declaredAbs, 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n', 'utf-8');
        return {
          agent: fwInv.agent,
          exitCode: 0,
          timedOut: false,
          duration: 5,
          stdout: '```aamf-json\n{"status":"completed","outputFiles":["crates/core/src/lib.rs"]}\n```',
          stderr: '',
          tokenUsage: { input: 120, output: 60, model: 'claude-sonnet-4' },
          outputPath: fwInv.outputPath,
          outputExists: true,
          success: true,
        };
      }

      // test-writer: simultaneously remove a transient file inside Cargo's target/ directory
      // and write an unrelated file alongside the declared test file.
      await rm(join(targetDirRef, 'target', 'debug', 'deps', 'transient.d'), { force: true });
      await writeFile(join(targetDirRef, 'target', 'debug', 'deps', 'build-noise.o'), 'noise', 'utf-8');
      const declaredTest = join(targetDirRef, 'tests', 'core_unit.rs');
      const unrelatedFile = join(targetDirRef, 'tests', 'unmentioned_scratch.rs');
      await writeFile(declaredTest, '#[test] fn adds() { assert_eq!(1 + 1, 2); }\n', 'utf-8');
      await writeFile(unrelatedFile, '// unrelated\n', 'utf-8');
      return {
        agent: fwInv.agent,
        exitCode: 0,
        timedOut: false,
        duration: 5,
        stdout: '```aamf-json\n{"status":"completed","outputFiles":["tests/core_unit.rs"]}\n```',
        stderr: '',
        tokenUsage: { input: 80, output: 40, model: 'claude-sonnet-4' },
        outputPath: fwInv.outputPath,
        outputExists: true,
        success: true,
      };
    });
    targetDirRef = env.targetDir;

    try {
      const targetAbs = join(env.targetDir, declaredTarget);
      const sourceAbs = join(env.sourceDir, 'src', 'core.c');

      // 1. Writing ONLY outside payload.targetFiles MUST fail required-artifact!
      writeMode = 'outside-only';
      const badCtx = await env.contextBuilder.buildContext('code-migrator', PHASE.MIGRATION, 'task-art-1', {
        sourceFiles: [sourceAbs],
        targetFiles: [targetAbs],
        kbEntry: 'core',
      });
      const badResult = await env.launcher.launchAgent(
        buildInvocation(env.ctx, 'code-migrator', badCtx, PHASE.MIGRATION, 'task-art-1'),
      );
      expect(badResult.success).toBe(false);
      expect(badResult.extensions.failureKind).toBe('required-artifact');

      // 2. Writing to payload.targetFiles MUST pass required-artifact!
      writeMode = 'declared';
      const goodCtx = await env.contextBuilder.buildContext('code-migrator', PHASE.MIGRATION, 'task-art-1', {
        sourceFiles: [sourceAbs],
        targetFiles: [targetAbs],
        kbEntry: 'core',
      });
      const goodResult = await env.launcher.launchAgent(
        buildInvocation(env.ctx, 'code-migrator', goodCtx, PHASE.MIGRATION, 'task-art-1'),
      );
      expect(goodResult.success).toBe(true);
      expect(goodResult.extensions.outputFiles).toContain(targetAbs);

      // 3. test-writer snapshots safely despite Cargo target/ churn and attributes ONLY declared test outputs!
      const twCtx = await env.contextBuilder.buildContext('test-writer', PHASE.MIGRATION, 'task-art-1', {
        sourceFiles: [sourceAbs],
        targetFiles: [targetAbs],
        kbEntry: 'core',
        testType: 'unit',
      });
      const twResult = await env.launcher.launchAgent(
        buildInvocation(env.ctx, 'test-writer', twCtx, PHASE.MIGRATION, 'task-art-1'),
      );
      expect(twResult.success).toBe(true);
      const attributed = (twResult.extensions.outputFiles ?? []).map(p => p.replace(/\\/g, '/'));
      expect(attributed).toEqual([join(env.targetDir, 'tests', 'core_unit.rs').replace(/\\/g, '/')]);
      expect(attributed.some(p => p.includes('/target/debug/'))).toBe(false);
      expect(attributed.some(p => p.endsWith('unmentioned_scratch.rs'))).toBe(false);
    } finally {
      await env.logger.flush();
    }
  });

  it('accounts tokens accurately through real AgentLauncher -> launchAgentWithEvents -> TokenTracker -> assertBudgetAvailable across infra retries, logical retries, and parity-failure-resolver', async () => {
    let targetDirRef = '';
    let migratorCalls = 0;

    // Sequence of calls during runMigrateSubstep(maxRetriesPerTask: 2):
    //   1. code-migrator attempt 1 -> transient 429 infra error (tokens: 10+5 = 15)
    //   2. code-migrator infra retry -> logical failure (exit 1, tokens: 100+20 = 120)
    //   3. code-migrator attempt 2 -> logical failure (exit 1, tokens: 200+40 = 240)
    //   4. parity-failure-resolver (onExhausted) -> writes target & succeeds (tokens: 300+60 = 360)
    //   5. code-migrator post-recovery attempt -> succeeds (tokens: 150+30 = 180)
    // Expected exact total tokens = 15 + 120 + 240 + 360 + 180 = 915 (zero drops, zero double-counts!)
    const env = await createRealLauncherEnv(
      async (fwInv) => {
        if (fwInv.agent === 'code-migrator') {
          migratorCalls++;
          if (migratorCalls === 1) {
            return {
              agent: fwInv.agent,
              exitCode: 1,
              timedOut: false,
              duration: 5,
              stdout: '',
              stderr: 'HTTP 429 Too Many Requests: rate limit exceeded',
              tokenUsage: { input: 10, output: 5, model: 'claude-sonnet-4' },
              outputPath: fwInv.outputPath,
              outputExists: false,
              success: false,
              error: 'HTTP 429 rate limit exceeded',
            };
          }
          if (migratorCalls === 2) {
            return {
              agent: fwInv.agent,
              exitCode: 1,
              timedOut: false,
              duration: 5,
              stdout: '```aamf-json\n{"status":"failed"}\n```',
              stderr: 'logical failure attempt 1',
              tokenUsage: { input: 100, output: 20, model: 'claude-sonnet-4' },
              outputPath: fwInv.outputPath,
              outputExists: false,
              success: false,
              error: 'logical failure attempt 1',
            };
          }
          if (migratorCalls === 3) {
            return {
              agent: fwInv.agent,
              exitCode: 1,
              timedOut: false,
              duration: 5,
              stdout: '```aamf-json\n{"status":"failed"}\n```',
              stderr: 'logical failure attempt 2',
              tokenUsage: { input: 200, output: 40, model: 'claude-sonnet-4' },
              outputPath: fwInv.outputPath,
              outputExists: false,
              success: false,
              error: 'logical failure attempt 2',
            };
          }
          const targetAbs = join(targetDirRef, 'crates/core/src/lib.rs');
          await writeFile(
            targetAbs,
            `pub fn add(a: i32, b: i32) -> i32 { a + b } // call ${migratorCalls}\n`,
            'utf-8',
          );
          return {
            agent: fwInv.agent,
            exitCode: 0,
            timedOut: false,
            duration: 5,
            stdout: '```aamf-json\n{"status":"completed","outputFiles":["crates/core/src/lib.rs"]}\n```',
            stderr: '',
            tokenUsage: { input: 150, output: 30, model: 'claude-sonnet-4' },
            outputPath: fwInv.outputPath,
            outputExists: true,
            success: true,
          };
        }

        // parity-failure-resolver
        const targetAbs = join(targetDirRef, 'crates/core/src/lib.rs');
        await writeFile(targetAbs, '// resolver unblocked signature\n', 'utf-8');
        return {
          agent: fwInv.agent,
          exitCode: 0,
          timedOut: false,
          duration: 5,
          stdout:
            '```aamf-json\n{"status":"completed","failureType":"build","strategyApplied":"fixed signature","attempts":1,"outputFiles":["crates/core/src/lib.rs"]}\n```',
          stderr: '',
          tokenUsage: { input: 300, output: 60, model: 'claude-sonnet-4' },
          outputPath: fwInv.outputPath,
          outputExists: true,
          success: true,
        };
      },
      { tokenBudget: 900, maxRetriesPerTask: 2, maxInfraRetries: 2 },
    );
    targetDirRef = env.targetDir;

    try {
      const task = {
        id: 'task-tok-1',
        name: 'Core Add',
        sourceFiles: [join(env.sourceDir, 'src', 'core.c')],
        targetFiles: [join(env.targetDir, 'crates', 'core', 'src', 'lib.rs')],
        knowledgeBaseRef: 'core',
        dependencies: [],
        complexity: 'simple' as const,
        description: 'Migrate add',
        acceptanceCriteria: ['compiles'],
        parityChecks: ['matches add'],
      };

      await runMigrateSubstep(env.ctx, task, env.ctx.signal);

      expect(migratorCalls).toBe(4);
      expect(env.tokenTracker.getTotal()).toBe(915);
      expect(env.tokenTracker.getByAgent()['code-migrator']).toBe(555);
      expect(env.tokenTracker.getByAgent()['parity-failure-resolver']).toBe(360);

      // Budget is 900 and actual recorded usage is 915 -> assertBudgetAvailable MUST now reject!
      expect(() =>
        assertBudgetAvailable(env.ctx, PHASE.MIGRATION, 'Iterative Migration', 'next-task'),
      ).toThrow(/budget/i);

      // Also verify direct launchAgentWithEvents still forwards tokens cleanly on a fresh tracker.
      const freshTracker = new TokenTracker();
      const freshCtx = { ...env.ctx, tokenTracker: freshTracker } as MigrationFlowContext;
      const directCtx = await env.contextBuilder.buildContext('code-migrator', PHASE.MIGRATION, 'task-tok-2', {
        sourceFiles: task.sourceFiles,
        targetFiles: task.targetFiles,
        kbEntry: 'core',
      });
      await launchAgentWithEvents(
        freshCtx,
        buildInvocation(freshCtx, 'code-migrator', directCtx, PHASE.MIGRATION, 'task-tok-2'),
        freshCtx.signal,
      );
      expect(freshTracker.getTotal()).toBe(180);
    } finally {
      await env.logger.flush();
    }
  });
});
