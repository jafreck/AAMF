/**
 * Slice 5 Replay Benchmark & Escape-Rate Audit Suite.
 *
 * Runs deterministic replay-backed migrations modeling:
 *   1. `tiny-python` (small single-unit acyclic Python -> TypeScript repo with
 *      Stage 2 trivial contract auto-skip),
 *   2. Multi-unit cyclic `zstd`-shaped C -> Rust graph (`common` with file-level
 *      call cycle `bitstream.c <-> entropy.c`, parallel `compress` + `decompress`
 *      dependents) with BOTH high-risk and low-risk tasks and seeded defects.
 *
 * Measures & asserts:
 *   - Billed cost (USD) and cost savings of `risk-gated` vs `every-task`,
 *   - Prefix cache hit rate (`cachedTokens / inputTokens`) AND exact
 *     `layer1Sha256` & `layer2Sha256` reuse across tasks within each unit,
 *   - Wall time to first verified unit (`cut-1`),
 *   - Merge-queue wait, rebase retries, discarded candidates,
 *   - Effective parallel width report (`parallel-width.json`),
 *   - Escape-rate comparison (`auditMode: 'risk-gated'` with reproducible
 *     deterministic hash sampling + Unit Gate vs `auditMode: 'every-task'`):
 *       * high-risk defects caught immediately at Task Gate in BOTH modes,
 *       * non-sampled low-risk tasks defer to Unit Gate with recorded deferral
 *         reasons & reproducible `computeDeterministicSampleValue` sampling,
 *       * deferred low-risk defects caught at Unit Gate and fixed by `resolver`,
 *       * ZERO escaped defects in final certified Git trees in BOTH modes.
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCodebaseSummary, openDb, openReadOnly } from '@jafreck/lore';
import {
  buildInitialObligations,
  extractSourceGraphSnapshot,
  type SourceIndexResult,
  type SourceIndexService,
} from '../../src/analysis/index.js';
import type {
  AgentBackendAdapter,
  BackendCommandRequest,
  BackendCommandSpec,
  BackendParsedOutput,
} from '../../src/agents/index.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type AuditMode,
  type CompilationUnitSpec,
  type MigrationSpec,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../src/spec/index.js';
import { computeDeterministicSampleValue } from '../../src/verification/index.js';
import { RunLedger } from '../../src/workspace/index.js';
import { AamfRuntime } from '../../src/pipeline/index.js';
import { createKeyedFakeWorkspace } from '../helpers/fake-git-workspace.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'pipeline', 'benchmarks-escape-rate');
const createdDirs: string[] = [];
const fakeWs = createKeyedFakeWorkspace();

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

async function writeTargetFile(cwd: string, relPath: string, content: string): Promise<void> {
  const full = join(cwd, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf-8');
}

afterEach(async () => {
  fakeWs.clear();
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// ─── Shared Benchmark Harness ────────────────────────────────────────────────

interface SourceFileSpec {
  readonly path: string;
  readonly symbolName: string;
  readonly exported?: boolean;
  readonly calls?: readonly string[];
}

function createFakeSourceIndexService(
  sourceRoot: string,
  fileSpecs: readonly SourceFileSpec[],
): Pick<SourceIndexService, 'index'> {
  return {
    async index(spec: MigrationSpec): Promise<SourceIndexResult> {
      const dbPath = join(spec.pipeline.stateDir, 'kb.db');
      await mkdir(dirname(dbPath), { recursive: true });
      const wdb = openDb(dbPath);
      try {
        wdb
          .prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)')
          .run(spec.source.branch, 0);
        wdb.prepare('DELETE FROM symbol_refs').run();
        wdb.prepare('DELETE FROM symbols').run();
        wdb.prepare('DELETE FROM files').run();

        const insFile = wdb.prepare(
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, ?, 180, 'baseline', 0)`,
        );
        const insSym = wdb.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
           VALUES (?, ?, 'function', 1, 16, ?, ?, 'baseline', 0)`,
        );
        const insCall = wdb.prepare(
          `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
           VALUES (?, ?, ?, ?, 6, 'direct', 'scip_definition', 'baseline', 0)`,
        );

        const symByName = new Map<string, { id: number; fileId: number }>();
        for (const fs of fileSpecs) {
          const fileId = Number(
            insFile.run(fs.path, spec.source.branch, spec.source.language).lastInsertRowid,
          );
          const symId = Number(
            insSym.run(fileId, fs.symbolName, `fn ${fs.symbolName}(x)`, fs.exported === false ? 0 : 1).lastInsertRowid,
          );
          symByName.set(fs.symbolName, { id: symId, fileId });
        }
        for (const fs of fileSpecs) {
          const caller = symByName.get(fs.symbolName)!;
          for (const calleeName of fs.calls ?? []) {
            const callee = symByName.get(calleeName);
            if (callee) {
              insCall.run(caller.id, caller.fileId, callee.id, calleeName);
            }
          }
        }
      } finally {
        wdb.close();
      }

      const rdb = openReadOnly(dbPath, { consumer: 'benchmark-test' });
      const summary = buildCodebaseSummary(rdb, { branch: spec.source.branch });
      const graph = extractSourceGraphSnapshot(rdb, {
        branch: spec.source.branch,
        rootDir: sourceRoot,
      });
      rdb.close();

      const obligations = buildInitialObligations(spec, graph);
      return {
        dbPath,
        fingerprint: 'fp-bench-v3',
        summary,
        graph,
        fileSccs: graph.fileSccs,
        obligations,
        moduleDocsDir: join(spec.pipeline.stateDir, 'analysis', 'module-docs'),
        mcpUrl: '',
        close: async () => undefined,
      };
    },
  };
}

interface PrefixHashObservation {
  readonly role: AgentRole;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly attempt: number;
  readonly layer1Sha256: string;
  readonly layer2Sha256: string;
}

class BenchmarkReplayBackend implements AgentBackendAdapter {
  readonly name = 'replay' as const;
  readonly observations: PrefixHashObservation[] = [];

  buildCommand(req: BackendCommandRequest): BackendCommandSpec {
    this.observations.push({
      role: req.role,
      unitId: req.unitId,
      taskId: req.taskId,
      attempt: req.attempt ?? 1,
      layer1Sha256: req.prompt.layer1Sha256,
      layer2Sha256: req.prompt.layer2Sha256,
    });
    return {
      command: 'bench-agent',
      args: [req.role, req.taskId ?? '', req.unitId ?? '', String(req.attempt ?? 1)],
      env: { ...req.extraEnv },
      stdin: req.prompt.combinedPrompt,
    };
  }

  parseOutput(stdout: string, stderr: string, exitCode: number): BackendParsedOutput {
    if (exitCode !== 0) {
      return {
        success: false,
        textContent: stdout,
        usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
        error: stderr || `exit ${exitCode}`,
      };
    }
    const parsed = JSON.parse(stdout) as {
      textContent: string;
      usage: { inputTokens: number; cachedTokens: number; outputTokens: number };
    };
    return {
      success: true,
      textContent: parsed.textContent,
      usage: parsed.usage,
    };
  }
}

interface AgentCtx {
  readonly role: AgentRole;
  readonly cwd: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly attempt: number;
  readonly prompt: string;
}

function createBenchmarkSandbox(
  onAgent: (ctx: AgentCtx) => Promise<{
    readonly json: Record<string, unknown>;
    readonly usage?: { inputTokens: number; cachedTokens: number; outputTokens: number };
  }>,
  options?: { readonly testRunner?: 'cargo' | 'vitest' },
): SandboxExecutor {
  const runner = options?.testRunner ?? 'cargo';
  return {
    confined: true,
    async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
      const start = Date.now();
      if (req.profile === 'online-agent' && req.command === 'bench-agent') {
        const [role, taskId, unitId, attemptStr] = req.args ?? [];
        const res = await onAgent({
          role: role as AgentRole,
          cwd: req.cwd,
          ...(taskId ? { taskId } : {}),
          ...(unitId ? { unitId } : {}),
          attempt: Number(attemptStr || '1'),
          prompt: req.stdin ?? '',
        });
        const textContent = `Done.\n\n\`\`\`aamf-json\n${JSON.stringify(res.json, null, 2)}\n\`\`\`\n`;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            textContent,
            usage: res.usage ?? { inputTokens: 2000, cachedTokens: 1500, outputTokens: 300 },
          }),
          stderr: '',
          durationMs: Math.max(1, Date.now() - start),
          timedOut: false,
        };
      }

      if (req.command === 'capture-oracle') {
        const oracleDir = req.env?.['AAMF_ORACLE_DIR'];
        if (!oracleDir) return { exitCode: 1, stdout: '', stderr: 'no oracle dir', durationMs: 1, timedOut: false };
        await mkdir(oracleDir, { recursive: true });
        await writeFile(join(oracleDir, 'golden.json'), JSON.stringify({ ok: true }), 'utf-8');
        return { exitCode: 0, stdout: 'captured\n', stderr: '', durationMs: 2, timedOut: false };
      }

      if (req.command === 'verify-oracle') {
        return { exitCode: 0, stdout: 'oracle passed\n', stderr: '', durationMs: 2, timedOut: false };
      }

      if (req.command.includes('mock-test') || /\b(?:cargo\s+test|vitest)\b/.test(req.command)) {
        const unit = / -p ([\w-]+)/.exec(req.command)?.[1];
        const src = unit ? join(req.cwd, 'crates', unit, 'src') : undefined;
        const names: string[] = [];
        if (runner === 'cargo' && src && existsSync(src)) {
          for (const file of await readdir(src)) {
            if (!file.endsWith('.rs')) continue;
            if ((await readFile(join(src, file), 'utf-8')).includes('#[test] fn ok()')) {
              names.push(`test ${file.slice(0, -3)}::tests::ok ... ok\n`);
            }
          }
        }
        const stdout = runner === 'vitest'
          ? ' Tests  3 passed (3)\n'
          : `${names.join('')}test result: ok. ${names.length || 3} passed; 0 failed; 0 ignored; 0 measured;\n`;
        return { exitCode: 0, stdout, stderr: '', durationMs: 2, timedOut: false };
      }

      return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 2, timedOut: false };
    },
  };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('pipeline/benchmarks-and-escape-rate (Slice 5 benchmark & risk-gated audit audit)', () => {
  it('benchmarks tiny-python single-unit acyclic migration with trivial contract auto-skip and full metrics', async () => {
    const root = await makeTempDir('tiny-python');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'pkg'), { recursive: true });
    await writeFile(join(sourceDir, 'pkg/math.py'), 'def add(a, b): return a + b\n');
    await writeFile(join(sourceDir, 'pkg/fmt.py'), 'def fmt(x): return str(x)\n');

    const spec = parseMigrationSpec({
      projectName: 'tiny-python',
      source: { path: sourceDir, language: 'python' },
      target: {
        outputPath: targetDir,
        language: 'typescript',
        commands: {
          build: 'mock-build',
          lint: 'mock-lint',
          test: 'mock-test',
          unitBuild: 'mock-build {unit}',
          unitTest: 'mock-test {unit}',
        },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const sourceIndexService = createFakeSourceIndexService(sourceDir, [
      { path: 'pkg/math.py', symbolName: 'add' },
      { path: 'pkg/fmt.py', symbolName: 'fmt' },
    ]);

    const units: CompilationUnitSpec[] = [
      {
        id: 'tiny-core',
        name: 'Tiny Python Core',
        targetPath: 'packages/tiny-core',
        sourceFiles: ['pkg/math.py', 'pkg/fmt.py'],
        dependsOn: [],
      },
    ];

    const backend = new BenchmarkReplayBackend();
    const runStartMs = Date.now();
    let firstVerifiedUnitMs = -1;

    const sandbox = createBenchmarkSandbox(
      async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'Single unit tiny-python plan',
              outputFiles: [],
              units,
              patterns: '# TS Patterns\nStrict ESM TypeScript.',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          const pathMatch = /`(packages\/[^`\s]+\.ts)`/.exec(req.prompt);
          const targetFile = pathMatch?.[1] ?? 'packages/tiny-core/src/math.ts';
          const isMath = targetFile.includes('math');
          await writeTargetFile(
            req.cwd,
            targetFile,
            isMath
              ? 'export function add(a: number, b: number): number { return a + b; }\n'
              : 'export function fmt(x: number): string { return String(x); }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: `Migrated ${targetFile}`,
              taskId: req.taskId!,
              implementedFiles: [targetFile],
              testFiles: [],
              dischargedPlaceholders: [],
            },
            usage: { inputTokens: 1600, cachedTokens: 1200, outputTokens: 200 },
          };
        }
        if (req.role === 'auditor') {
          if (req.unitId === 'tiny-core' && firstVerifiedUnitMs < 0) {
            firstVerifiedUnitMs = Date.now() - runStartMs;
          }
          return {
            json: {
              status: 'completed',
              summary: 'Audit ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['packages/tiny-core/src/math.ts'], checkedSymbols: ['add', 'fmt'] },
              findings: [],
            },
          };
        }
        if (req.role === 'e2e-tester') {
          await writeTargetFile(req.cwd, 'tests/e2e.test.ts', 'export const ok = true;\n');
          return {
            json: {
              status: 'completed',
              summary: 'E2E added',
              suites: [{ name: 'e2e', filePath: 'tests/e2e.test.ts', coveredUnits: ['tiny-core'], scenarios: ['add-fmt'] }],
            },
          };
        }
        if (req.role === 'doc-writer') {
          await writeTargetFile(req.cwd, 'README.md', '# tiny-python\n');
          return {
            json: {
              status: 'completed',
              summary: 'Docs added',
              documents: [{ path: 'README.md', kind: 'readme', title: 'README' }],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok' } };
      },
      { testRunner: 'vitest' },
    );

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'bench-tiny-python',
      sandbox,
      backend,
      sourceIndexService,
    });
    const res = await runtime.run();
    const totalWallMs = Date.now() - runStartMs;

    expect(res.status).toBe('completed');
    expect(res.stage2?.plan.tasks.length).toBeGreaterThan(0);
    expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(firstVerifiedUnitMs).toBeGreaterThanOrEqual(0);
    expect(firstVerifiedUnitMs).toBeLessThanOrEqual(totalWallMs + 50);

    // Verify prefix reuse across both implementer tasks in `tiny-core`
    const implObs = backend.observations.filter((o) => o.role === 'implementer' && o.unitId === 'tiny-core');
    expect(implObs).toHaveLength(2);
    expect(implObs[0]!.layer1Sha256).toBe(implObs[1]!.layer1Sha256);
    expect(implObs[0]!.layer2Sha256).toBe(implObs[1]!.layer2Sha256);

    const report = res.stage5!.report;
    expect(report.cost.costUsd).toBeGreaterThan(0);
    expect(report.cost.cacheHitRate).toBeGreaterThan(0.5);
    expect(report.execution.mergeQueueWaitMs).toBeGreaterThanOrEqual(0);
    expect(report.execution.discardedCandidates).toBeGreaterThanOrEqual(0);
    expect(report.execution.effectiveParallelWidth).toBeGreaterThanOrEqual(1);
  });

  it('benchmarks multi-unit cyclic zstd-shaped graph and compares risk-gated (deterministic sampling + Unit Gate) vs every-task escape rates', async () => {
    interface ZstdRunMetrics {
      readonly mode: AuditMode;
      readonly planHash: string;
      readonly costUsd: number;
      readonly cacheHitRate: number;
      readonly wallTimeToFirstUnitMs: number;
      readonly totalWallMs: number;
      readonly mergeQueueWaitMs: number;
      readonly discardedCandidates: number;
      readonly effectiveParallelWidth: number;
      readonly serializationRatio: number;
      readonly taskAuditorInvocations: number;
      readonly unitAuditorInvocations: number;
      readonly resolverInvocations: number;
      readonly highRiskCaughtAtTaskGate: boolean;
      readonly lowRiskCaughtAtTaskGate: boolean;
      readonly lowRiskCaughtAtUnitGate: boolean;
      readonly deferredTaskGates: readonly { readonly gateName: string; readonly deferralReason?: string }[];
      readonly escapedDefects: readonly string[];
      readonly prefixReuseByUnit: Readonly<Record<string, { readonly tasks: number; readonly uniqueL1: number; readonly uniqueL2: number }>>;
      readonly taskIdsByUnit: Readonly<Record<string, readonly string[]>>;
    }

    async function runZstdScenario(auditMode: AuditMode, sampleRate: number): Promise<ZstdRunMetrics> {
      const root = await makeTempDir(`zstd-${auditMode}`);
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'lib/common'), { recursive: true });
      await mkdir(join(sourceDir, 'lib/compress'), { recursive: true });
      await mkdir(join(sourceDir, 'lib/decompress'), { recursive: true });

      // Cyclic `common` unit (bitstream.c <-> entropy.c), plus parallel `compress` and `decompress` units.
      // Public API files (`exported: true`) are high-risk; internal helpers (`exported: false`) are low-risk.
      const sourceSpecs: SourceFileSpec[] = [
        { path: 'lib/common/bitstream.c', symbolName: 'bit_read', exported: true, calls: ['entropy_decode'] },
        { path: 'lib/common/entropy.c', symbolName: 'entropy_decode', exported: true, calls: ['bit_read'] },
        { path: 'lib/compress/zstd_cctx.c', symbolName: 'zstd_compress_frame', exported: true, calls: ['bit_read'] },
        { path: 'lib/compress/zstd_fast.c', symbolName: 'zstd_compress_fast', exported: false, calls: ['entropy_decode'] },
        { path: 'lib/compress/zstd_opt.c', symbolName: 'zstd_compress_opt', exported: false, calls: ['entropy_decode'] },
        { path: 'lib/decompress/zstd_dctx.c', symbolName: 'zstd_decompress_frame', exported: false, calls: ['bit_read'] },
        { path: 'lib/decompress/zstd_ddict.c', symbolName: 'zstd_load_ddict', exported: false, calls: ['entropy_decode'] },
        { path: 'lib/decompress/huf_decomp.c', symbolName: 'huf_decompress', exported: false, calls: ['bit_read'] },
      ];

      for (const s of sourceSpecs) {
        await writeFile(join(sourceDir, s.path), `int ${s.symbolName}(int x) { return x + 1; }\n`, 'utf-8');
      }

      const spec = parseMigrationSpec({
        projectName: `zstd-${auditMode}`,
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: {
            build: 'mock-build',
            lint: 'mock-lint',
            test: 'mock-test',
            unitBuild: 'mock-build -p {unit}',
            unitTest: 'mock-test -p {unit}',
          },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: {
          auditMode,
          sampleRate,
          maxTaskRetries: 2,
          maxUnitRetries: 2,
        },
        agents: { runtime: 'replay', concurrency: 4 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        {
          id: 'common',
          name: 'Common Bitstream & Entropy (Cyclic SCC)',
          targetPath: 'crates/common',
          sourceFiles: ['lib/common/bitstream.c', 'lib/common/entropy.c'],
          dependsOn: [],
        },
        {
          id: 'compress',
          name: 'Compressor',
          targetPath: 'crates/compress',
          sourceFiles: ['lib/compress/zstd_cctx.c', 'lib/compress/zstd_fast.c', 'lib/compress/zstd_opt.c'],
          dependsOn: ['common'],
        },
        {
          id: 'decompress',
          name: 'Decompressor',
          targetPath: 'crates/decompress',
          sourceFiles: ['lib/decompress/zstd_dctx.c', 'lib/decompress/zstd_ddict.c', 'lib/decompress/huf_decomp.c'],
          dependsOn: ['common'],
        },
      ];

      const backend = new BenchmarkReplayBackend();
      const runStartMs = Date.now();
      let wallTimeToFirstUnitMs = -1;
      let taskAuditorInvocations = 0;
      let unitAuditorInvocations = 0;
      let resolverInvocations = 0;
      let highRiskCaughtAtTaskGate = false;
      let lowRiskCaughtAtTaskGate = false;
      let lowRiskCaughtAtUnitGate = false;

      // Track first-attempt defect seeding for:
      //  - HIGH-RISK file (`zstd_cctx` uses `pub extern "C"` + `unsafe` -> ALWAYS triggers Task Gate audit)
      //  - LOW-RISK file (`huf_decomp` is pure internal helper -> deferred in risk-gated if not sampled!)
      const implAttempts = new Map<string, number>();

      const sandbox = createBenchmarkSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '3-unit zstd architecture preserving cyclic common SCC',
              outputFiles: [],
              units,
              patterns: '# Zstd Rust Patterns\nZero-copy slices, safe wrappers around C ABI.',
              boundaryContracts: [
                { unitId: 'common', contract: 'Bitstream & FSE/Huffman shared traits', sharedTypes: ['BitReader'] },
              ],
              ownershipSketch: {},
              risks: ['Cyclic bitstream/entropy dependency inside common'],
            },
          };
        }

        if (req.role === 'implementer') {
          const taskId = req.taskId!;
          const unitId = req.unitId!;
          const attempt = (implAttempts.get(taskId) ?? 0) + 1;
          implAttempts.set(taskId, attempt);

          // Extract all ownedPaths assigned to this task from the prompt (scoped to this unit)
          const ownedMatches = [...req.prompt.matchAll(/`(crates\/[^`\s]+\.rs)`/g)].map((m) => m[1]!);
          const targetFiles = [...new Set(ownedMatches)].filter(
            (p) => p.startsWith(`crates/${unitId}/`) && !p.endsWith('contract.rs'),
          );
          const filesToWrite = targetFiles.length > 0 ? targetFiles : [`crates/${unitId}/src/${taskId}.rs`];

          for (const tf of filesToWrite) {
            const stem = tf.split('/').pop()!.replace(/\.rs$/, '');
            const isHighRisk = stem.includes('zstd_cctx');
            const isLowRiskDefective = stem.includes('huf_decomp');

            if (isHighRisk && attempt === 1) {
              // Seed high-risk defect (#[repr(C)] wire format + std::sync::Mutex concurrency + SEEDED_DEFECT:HIGH)
              await writeTargetFile(
                req.cwd,
                tf,
                `// SEEDED_DEFECT:HIGH\n#[repr(C)]\npub struct FrameHeader { pub magic: u32 }\npub fn ${stem}(x: i32) -> i32 { let m = std::sync::Mutex::new(x); *m.lock().unwrap() + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::${stem}(1), 2); } }\n`,
              );
            } else if (isHighRisk) {
              // Fixed on attempt 2 after Task Gate auditor rejection
              await writeTargetFile(
                req.cwd,
                tf,
                `#[repr(C)]\npub struct FrameHeader { pub magic: u32 }\npub fn ${stem}(x: i32) -> i32 { let m = std::sync::Mutex::new(x); m.lock().unwrap().saturating_add(1) }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::${stem}(1), 2); } }\n`,
              );
            } else if (isLowRiskDefective && attempt === 1) {
              // Seed subtle low-risk semantic defect (passes unit tests, caught by auditor at Task Gate or Unit Gate!)
              await writeTargetFile(
                req.cwd,
                tf,
                `// SEEDED_DEFECT:LOW\nfn ${stem}(x: i32) -> i32 { x + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::${stem}(1), 2); } }\n`,
              );
            } else {
              await writeTargetFile(
                req.cwd,
                tf,
                `fn ${stem}(x: i32) -> i32 { x + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::${stem}(1), 2); } }\n`,
              );
            }
          }

          return {
            json: {
              status: 'completed',
              summary: `Implemented ${taskId} (attempt ${attempt})`,
              taskId,
              implementedFiles: filesToWrite,
              testFiles: filesToWrite,
              dischargedPlaceholders: [],
            },
            usage: { inputTokens: 3000, cachedTokens: 2400, outputTokens: 400 },
          };
        }

        if (req.role === 'auditor') {
          const isTaskAudit = Boolean(req.taskId);
          const isUnitAudit = !req.taskId && Boolean(req.unitId);
          if (isTaskAudit) taskAuditorInvocations += 1;
          if (isUnitAudit) unitAuditorInvocations += 1;

          // Inspect real files in req.cwd for SEEDED_DEFECT markers!
          const candidateFiles = isTaskAudit
            ? [...req.prompt.matchAll(/`(crates\/[^`\s]+\.rs)`/g)].map((m) => m[1]!)
            : isUnitAudit
              ? [...req.prompt.matchAll(/`(crates\/[^`\s]+\.rs)`/g)].map((m) => m[1]!)
              : [];
          const uniqueFiles = [...new Set(candidateFiles)];

          for (const rel of uniqueFiles) {
            const content = await readFile(join(req.cwd, rel), 'utf-8').catch(() => '');
            if (content.includes('SEEDED_DEFECT:HIGH')) {
              if (isTaskAudit) highRiskCaughtAtTaskGate = true;
              return {
                json: {
                  status: 'completed',
                  summary: `Caught high-risk defect in ${rel}`,
                  outputFiles: [],
                  passed: false,
                  coverage: { checkedFiles: [rel], checkedSymbols: ['zstd_compress_frame'] },
                  findings: [
                    {
                      id: `defect:high:${rel}`,
                      severity: 'critical',
                      category: 'unsafe-semantic-defect',
                      message: `Detected SEEDED_DEFECT:HIGH in ${rel}`,
                      filePath: rel,
                      repairPaths: [rel],
                    },
                  ],
                },
                usage: { inputTokens: 2500, cachedTokens: 1900, outputTokens: 250 },
              };
            }
            if (content.includes('SEEDED_DEFECT:LOW')) {
              if (isTaskAudit) lowRiskCaughtAtTaskGate = true;
              if (isUnitAudit) lowRiskCaughtAtUnitGate = true;
              return {
                json: {
                  status: 'completed',
                  summary: `Caught low-risk defect in ${rel}`,
                  outputFiles: [],
                  passed: false,
                  coverage: { checkedFiles: [rel], checkedSymbols: ['huf_decompress'] },
                  findings: [
                    {
                      id: `defect:low:${rel}`,
                      severity: 'major',
                      category: 'semantic-parity-defect',
                      message: `Detected SEEDED_DEFECT:LOW in ${rel}`,
                      filePath: rel,
                      repairPaths: [rel],
                    },
                  ],
                },
                usage: { inputTokens: 2500, cachedTokens: 1900, outputTokens: 250 },
              };
            }
          }

          if (isUnitAudit && wallTimeToFirstUnitMs < 0) {
            wallTimeToFirstUnitMs = Date.now() - runStartMs;
          }

          return {
            json: {
              status: 'completed',
              summary: 'Audit passed cleanly',
              outputFiles: [],
              passed: true,
              coverage: {
                checkedFiles: uniqueFiles.length > 0 ? uniqueFiles : ['Cargo.toml'],
                checkedSymbols: ['checked'],
              },
              findings: [],
              ...(isUnitAudit && req.prompt.includes('Frozen Queue F_0') && req.prompt.includes('defect:low:') ? { verdicts: [{
                findingId: /`(defect:low:[^`]+)`/.exec(req.prompt)?.[1],
                status: 'confirmed-fixed',
                evidence: 'Verified crates/decompress/src/huf_decomp.rs after the scoped resolver edit',
              }] } : {}),
            },
            usage: { inputTokens: 2500, cachedTokens: 1900, outputTokens: 200 },
          };
        }

        if (req.role === 'resolver') {
          resolverInvocations += 1;
          // Unit-gate resolver removes SEEDED_DEFECT:LOW in huf_decomp.rs
          const hufPath = 'crates/decompress/src/huf_decomp.rs';
          await writeTargetFile(
            req.cwd,
            hufPath,
            'fn huf_decompress(x: i32) -> i32 { x + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::huf_decompress(1), 2); } }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Fixed low-risk semantic defect in huf_decomp.rs',
              resolvedFindingIds: [`defect:low:${hufPath}`],
              unresolvedFindingIds: [],
              modifiedFiles: [hufPath],
            },
            usage: { inputTokens: 2200, cachedTokens: 1600, outputTokens: 250 },
          };
        }

        if (req.role === 'e2e-tester') {
          await writeTargetFile(req.cwd, 'tests/e2e_zstd.rs', '#[test] fn roundtrip() { assert!(true); }\n');
          return {
            json: {
              status: 'completed',
              summary: 'E2E zstd roundtrip added',
              suites: [{ name: 'zstd-e2e', filePath: 'tests/e2e_zstd.rs', coveredUnits: ['common', 'compress', 'decompress'], scenarios: ['roundtrip'] }],
            },
          };
        }

        if (req.role === 'doc-writer') {
          await writeTargetFile(req.cwd, 'MIGRATION.md', '# zstd-rs migration\n');
          return {
            json: {
              status: 'completed',
              summary: 'Docs written',
              documents: [{ path: 'MIGRATION.md', kind: 'migration-notes', title: 'Migration Notes' }],
            },
          };
        }

        return { json: { status: 'completed', summary: 'ok' } };
      });

      const runtime = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: `bench-zstd-${auditMode}`,
        sandbox,
        backend,
        sourceIndexService: createFakeSourceIndexService(sourceDir, sourceSpecs),
      });

      const res = await runtime.run();
      const totalWallMs = Date.now() - runStartMs;
      expect(res.status).toBe('completed');
      expect(res.stage5?.assuranceLevel).toBe('differentially-verified');

      // Inspect parallel-width.json persisted in Stage 2
      const widthJson = JSON.parse(
        await readFile(join(stateDir, 'plan', 'parallel-width.json'), 'utf-8'),
      ) as { effectiveParallelWidth: number; serializationRatio: number };
      expect(widthJson.effectiveParallelWidth).toBeGreaterThan(1);

      // Inspect final certified Git tree for ZERO escaped defects!
      const gitRepo = fakeWs.createGitRepo({
        targetRoot: targetDir,
        stateDir,
        runId: `bench-zstd-${auditMode}`,
      });
      const finalEntries = await gitRepo.readTreeEntries(res.stage5!.finalTree);
      const escapedDefects: string[] = [];
      for (const [relPath, entry] of finalEntries) {
        const blob = await gitRepo.readBlob(entry.oid);
        if (blob.includes('SEEDED_DEFECT')) {
          escapedDefects.push(relPath);
        }
      }

      // Inspect RunLedger for deferred task audits & deferral reasons
      const ledger = new RunLedger(join(stateDir, 'run.db'));
      const deferredTaskGates = ledger
        .listGateResults({ generation: res.generation })
        .filter((g) => g.scopeKind === 'task' && g.deferred)
        .map((g) => ({ gateName: g.gateName, deferralReason: g.deferralReason }));
      ledger.close();

      // Compute Layer 1 & Layer 2 prefix reuse per unit for implementer tasks
      const prefixReuseByUnit: Record<string, { tasks: number; uniqueL1: number; uniqueL2: number }> = {};
      const taskIdsByUnit: Record<string, string[]> = {};
      for (const unit of units) {
        const unitObs = backend.observations.filter(
          (o) => o.role === 'implementer' && o.unitId === unit.id && o.attempt === 1,
        );
        prefixReuseByUnit[unit.id] = {
          tasks: unitObs.length,
          uniqueL1: new Set(unitObs.map((o) => o.layer1Sha256)).size,
          uniqueL2: new Set(unitObs.map((o) => o.layer2Sha256)).size,
        };
        taskIdsByUnit[unit.id] = unitObs.map((o) => o.taskId!).sort();
      }

      const report = res.stage5!.report;
      return {
        mode: auditMode,
        planHash: res.stage2!.plan.planHash,
        costUsd: report.cost.costUsd,
        cacheHitRate: report.cost.cacheHitRate,
        wallTimeToFirstUnitMs,
        totalWallMs,
        mergeQueueWaitMs: report.execution.mergeQueueWaitMs,
        discardedCandidates: report.execution.discardedCandidates,
        effectiveParallelWidth: report.execution.effectiveParallelWidth,
        serializationRatio: report.execution.serializationRatio,
        taskAuditorInvocations,
        unitAuditorInvocations,
        resolverInvocations,
        highRiskCaughtAtTaskGate,
        lowRiskCaughtAtTaskGate,
        lowRiskCaughtAtUnitGate,
        deferredTaskGates,
        escapedDefects,
        prefixReuseByUnit,
        taskIdsByUnit,
      };
    }

    // Run all three independent scenarios concurrently on the identical cyclic zstd-shaped codebase:
    //  - `every-task` baseline
    //  - `risk-gated` with deterministic hash sampling (sampleRate = 0.0 so low-risk defers to Unit Gate)
    //  - `risk-gated` with deterministic hash sampling (sampleRate = 0.5)
    const [everyTask, riskGated, sampledRun] = await Promise.all([
      runZstdScenario('every-task', 0),
      runZstdScenario('risk-gated', 0),
      runZstdScenario('risk-gated', 0.5),
    ]);

    // 1. ZERO escaped defects in BOTH modes!
    expect(everyTask.escapedDefects).toEqual([]);
    expect(riskGated.escapedDefects).toEqual([]);

    // 2. High-risk defect caught IMMEDIATELY at Task Gate in BOTH modes!
    expect(everyTask.highRiskCaughtAtTaskGate).toBe(true);
    expect(riskGated.highRiskCaughtAtTaskGate).toBe(true);

    // 3. Low-risk defect caught at Task Gate in every-task, deferred & caught at Unit Gate in risk-gated!
    expect(everyTask.lowRiskCaughtAtTaskGate).toBe(true);
    expect(riskGated.lowRiskCaughtAtTaskGate).toBe(false);
    expect(riskGated.lowRiskCaughtAtUnitGate).toBe(true);
    expect(riskGated.resolverInvocations).toBe(1);

    // 4. Risk-gated invokes fewer Task Gate audits, records explicit deferral reasons, and costs less!
    expect(riskGated.taskAuditorInvocations).toBeLessThan(everyTask.taskAuditorInvocations);
    expect(riskGated.deferredTaskGates.length).toBeGreaterThanOrEqual(4);
    for (const dg of riskGated.deferredTaskGates) {
      expect(dg.gateName).toMatch(/^task-audit:/);
      expect(dg.deferralReason).toContain('auditMode=risk-gated');
      expect(dg.deferralReason).toContain('sampleHash=');
    }
    expect(everyTask.deferredTaskGates).toHaveLength(0);
    expect(riskGated.costUsd).toBeGreaterThan(0);
    expect(riskGated.costUsd).toBeLessThan(everyTask.costUsd);

    // 5. Prefix cache reuse: within every multi-task unit (`compress`, `decompress`),
    //    ALL tasks share the EXACT same layer1Sha256 and layer2Sha256!
    for (const run of [everyTask, riskGated]) {
      expect(run.cacheHitRate).toBeGreaterThan(0.6);
      expect(run.wallTimeToFirstUnitMs).toBeGreaterThanOrEqual(0);
      expect(run.wallTimeToFirstUnitMs).toBeLessThanOrEqual(run.totalWallMs + 50);
      expect(run.mergeQueueWaitMs).toBeGreaterThanOrEqual(0);
      expect(run.discardedCandidates).toBeGreaterThanOrEqual(1); // at least high-risk attempt 1 rejected
      expect(run.effectiveParallelWidth).toBeGreaterThan(1);
      expect(run.prefixReuseByUnit['compress']!.tasks).toBe(3);
      expect(run.prefixReuseByUnit['compress']!.uniqueL1).toBe(1);
      expect(run.prefixReuseByUnit['compress']!.uniqueL2).toBe(1);
      expect(run.prefixReuseByUnit['decompress']!.tasks).toBe(3);
      expect(run.prefixReuseByUnit['decompress']!.uniqueL1).toBe(1);
      expect(run.prefixReuseByUnit['decompress']!.uniqueL2).toBe(1);
    }

    // 6. Reproducible deterministic hash sampling check:
    //    verify `sampleRate = 0.5` deterministically selects the exact subset of tasks whose
    //    `computeDeterministicSampleValue(planHash, taskId) < 0.5`!
    expect(sampledRun.escapedDefects).toEqual([]);
    const deferredIds = new Set(
      sampledRun.deferredTaskGates.map((g) => g.gateName.replace(/^task-audit:/, '')),
    );
    for (const taskId of sampledRun.taskIdsByUnit['decompress']!) {
      const h = computeDeterministicSampleValue(sampledRun.planHash, taskId);
      const secondH = computeDeterministicSampleValue(sampledRun.planHash, taskId);
      expect(h).toBe(secondH); // strictly reproducible hash
      if (h >= 0.5) {
        expect(deferredIds.has(taskId)).toBe(true);
      } else {
        expect(deferredIds.has(taskId)).toBe(false);
      }
    }
  });
});
