/**
 * Targeted unit & edge-case tests for AAMF v2 pipeline modules:
 *   - `src/pipeline/types.ts` (`parseStopBoundary`, `resolveUnitPackageName`,
 *     `applyDeclarativeWiring`, `auditorOutputToGateResult`)
 *   - `src/pipeline/stage1.ts`, `stage2.ts`, `stage3.ts`, `stage4.ts`, `runtime.ts`
 *     error/exhaustion paths, `dryRun`, `adopt()` (patch file, inline diff,
 *     invalid input, gate failure), `retry()` (invalid target, unit retry,
 *     preimage conflict -> `requires-rewind`), and cross-platform unverified
 *     build-profile obligation handling.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { resolveTargetLanguagePack } from '../../src/languages/registry.js';
import { Logger } from '../../src/logging/logger.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type CompilationUnitSpec,
  type MigrationSpec,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../src/spec/index.js';
import {
  AamfV2Runtime,
  applyDeclarativeWiring,
  auditorOutputToGateResult,
  parseStopBoundary,
  resolveUnitPackageName,
  shouldSkipContracts,
} from '../../src/pipeline/index.js';
import { GitWorkspaceRepo, RunLedger, SandboxService } from '../../src/workspace/index.js';

const SCRATCH_ROOT = join(process.cwd(), 'tmp', 'pipeline-tests', 'edge-cases');
const createdDirs: string[] = [];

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
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// ─── Shared Lightweight Harness ──────────────────────────────────────────────

class MockAdapter implements AgentBackendAdapter {
  readonly name = 'replay' as const;

  buildCommand(req: BackendCommandRequest): BackendCommandSpec {
    return {
      command: 'mock-edge-agent',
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
    const parsed = JSON.parse(stdout) as { textContent: string };
    return {
      success: true,
      textContent: parsed.textContent,
      usage: { inputTokens: 400, cachedTokens: 200, outputTokens: 100 },
    };
  }
}

function createFakeSourceIndex(
  sourceRoot: string,
  files: readonly { readonly path: string; readonly symbol: string; readonly calls?: readonly string[] }[],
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
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, ?, 100, 'baseline', 0)`,
        );
        const insSym = wdb.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
           VALUES (?, ?, 'function', 1, 10, ?, 1, 'baseline', 0)`,
        );
        const insRef = wdb.prepare(
          `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
           VALUES (?, ?, ?, ?, 5, 'direct', 'resolved', 'baseline', 0)`,
        );
        const idsBySymbol = new Map<string, { fileId: number; symId: number }>();
        for (const f of files) {
          const fid = Number(insFile.run(f.path, spec.source.branch, spec.source.language).lastInsertRowid);
          const sid = Number(insSym.run(fid, f.symbol, `int ${f.symbol}(int x)`).lastInsertRowid);
          idsBySymbol.set(f.symbol, { fileId: fid, symId: sid });
        }
        for (const f of files) {
          const caller = idsBySymbol.get(f.symbol);
          if (!caller || !f.calls) continue;
          for (const calleeName of f.calls) {
            const callee = idsBySymbol.get(calleeName);
            if (callee) {
              insRef.run(caller.symId, caller.fileId, callee.symId, calleeName);
            }
          }
        }
      } finally {
        wdb.close();
      }
      const rdb = openReadOnly(dbPath, { consumer: 'edge-test' });
      const summary = buildCodebaseSummary(rdb, { branch: spec.source.branch });
      const graph = extractSourceGraphSnapshot(rdb, { branch: spec.source.branch, rootDir: sourceRoot });
      rdb.close();
      return {
        dbPath,
        fingerprint: 'fp-edge',
        summary,
        graph,
        fileSccs: graph.fileSccs,
        obligations: buildInitialObligations(spec, graph),
        moduleDocsDir: join(spec.pipeline.stateDir, 'analysis', 'module-docs'),
        mcpUrl: '',
        close: async () => undefined,
      };
    },
  };
}

function createMockSandbox(
  onAgent: (ctx: {
    readonly role: AgentRole;
    readonly cwd: string;
    readonly taskId?: string;
    readonly unitId?: string;
    readonly attempt: number;
    readonly prompt: string;
  }) => Promise<{ readonly json?: Record<string, unknown>; readonly fail?: string }>,
  onOffline?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>,
): SandboxExecutor {
  return {
    confined: true,
    async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
      if (req.profile === 'online-agent' && req.command === 'mock-edge-agent') {
        const [role, taskId, unitId, attemptStr] = req.args ?? [];
        const res = await onAgent({
          role: role as AgentRole,
          cwd: req.cwd,
          ...(taskId ? { taskId } : {}),
          ...(unitId ? { unitId } : {}),
          attempt: Number(attemptStr || '1'),
          prompt: req.stdin ?? '',
        });
        if (res.fail) {
          return { exitCode: 1, stdout: '', stderr: res.fail, durationMs: 1, timedOut: false };
        }
        const textContent = `Done.\n\n\`\`\`aamf-json\n${JSON.stringify(res.json ?? {}, null, 2)}\n\`\`\`\n`;
        return {
          exitCode: 0,
          stdout: JSON.stringify({ textContent }),
          stderr: '',
          durationMs: 1,
          timedOut: false,
        };
      }
      if (onOffline) {
        const custom = await onOffline(req);
        if (custom) return custom;
      }
      if (req.command.includes('mock-test') || /\bcargo\s+test\b/.test(req.command)) {
        return {
          exitCode: 0,
          stdout: 'running 2 tests\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured;\n',
          stderr: '',
          durationMs: 1,
          timedOut: false,
        };
      }
      return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false };
    },
  };
}

// ─── Unit Tests for pipeline/types.ts & stage2.ts helpers ────────────────────

describe('pipeline/types & stage2 pure helpers', () => {
  it('parses valid and invalid stop boundaries', () => {
    expect(parseStopBoundary(undefined)).toEqual({ kind: 'final' });
    expect(parseStopBoundary('final')).toEqual({ kind: 'final' });
    expect(parseStopBoundary('plan')).toEqual({ kind: 'plan' });
    expect(parseStopBoundary('skeleton')).toEqual({ kind: 'skeleton' });
    expect(parseStopBoundary('verified')).toEqual({ kind: 'verified' });
    expect(parseStopBoundary('unit:core')).toEqual({ kind: 'unit', unitId: 'core' });
    expect(() => parseStopBoundary('unit:   ' as `unit:${string}`)).toThrow(/non-empty/);
    expect(() => parseStopBoundary('invalid-stop' as unknown as 'final')).toThrow(/Unsupported stop boundary/);
  });

  it('resolves unit package names from Cargo.toml, guards traversal, and falls back cleanly', async () => {
    const dir = await makeTempDir('resolve-pkg');
    const rustPack = resolveTargetLanguagePack('rust');
    const unit: CompilationUnitSpec = {
      id: 'u-core',
      name: 'Core',
      targetPath: 'crates/u-core',
      packageName: 'fallback-pkg',
      sourceFiles: ['a.c'],
      dependsOn: [],
    };

    // Without Cargo.toml -> falls back to unit.packageName
    expect(await resolveUnitPackageName(rustPack, dir, unit)).toBe('fallback-pkg');
    // Without packageName -> falls back to unit.id
    expect(await resolveUnitPackageName(rustPack, dir, { ...unit, packageName: undefined })).toBe('u-core');

    // With Cargo.toml on disk -> resolves real Cargo package name
    await writeTargetFile(dir, 'crates/u-core/Cargo.toml', '[package]\nname = "actual-crate"\nversion = "0.1.0"\n');
    expect(await resolveUnitPackageName(rustPack, dir, unit)).toBe('actual-crate');
  });

  it('applies declarative wiring across Rust, TypeScript, and generic language packs', async () => {
    const dir = await makeTempDir('wiring');
    const emptyDelta = { added: [], modified: [], deleted: [] };

    // 1. Rust pack: writes to active src/lib.rs (not root lib.rs), normalizes `pub mod ...;` input, deduplicates, updates Cargo.toml
    const rustPack = resolveTargetLanguagePack('rust');
    await writeTargetFile(dir, 'crates/r1/Cargo.toml', '[package]\nname = "r1"\nversion = "0.1.0"\n');
    await writeTargetFile(dir, 'crates/r1/src/lib.rs', '// crate root\n');
    await applyDeclarativeWiring(
      dir,
      {
        modules: ['alpha', 'pub mod beta;'],
        exports: ['alpha::run', 'pub use beta::stop;'],
        manifestDeps: { serde: '1.0', thiserror: '2.0' },
      },
      emptyDelta,
      rustPack,
      'crates/r1',
    );
    // Re-applying same delta (including prefixed syntax) is idempotent
    await applyDeclarativeWiring(
      dir,
      { modules: ['pub mod alpha;', 'beta'], exports: ['alpha::run'], manifestDeps: { serde: '1.0' } },
      emptyDelta,
      rustPack,
      'crates/r1',
    );
    const libRs = await readFile(join(dir, 'crates/r1/src/lib.rs'), 'utf-8');
    expect(libRs).toContain('pub mod alpha;');
    expect(libRs).toContain('pub mod beta;');
    expect(libRs).not.toContain('pub mod pub mod');
    expect(libRs).toContain('pub use alpha::run;');
    expect(libRs).toContain('pub use beta::stop;');
    expect(libRs.match(/pub mod alpha;/g)?.length).toBe(1);
    expect(libRs.match(/pub mod beta;/g)?.length).toBe(1);

    const cargoToml = await readFile(join(dir, 'crates/r1/Cargo.toml'), 'utf-8');
    expect(cargoToml).toContain('[dependencies]');
    expect(cargoToml).toContain('serde = "1.0"');
    expect(cargoToml).toContain('thiserror = "2.0"');
    expect(cargoToml.match(/serde\s*=/g)?.length).toBe(1);

    // Rust pack skips cleanly if Cargo.toml absent
    await applyDeclarativeWiring(
      dir,
      { manifestDeps: { anyhow: '1.0' } },
      emptyDelta,
      rustPack,
      'crates/no-cargo',
    );

    // 2. TypeScript pack: updates unit barrel & package.json
    const tsPack = resolveTargetLanguagePack('typescript');
    await writeTargetFile(dir, join('packages/ts1', tsPack.unitRootBarrels[0]!), '// header');
    await writeTargetFile(dir, 'packages/ts1/package.json', JSON.stringify({ name: 'ts1' }));
    await applyDeclarativeWiring(
      dir,
      {
        modules: ['math'],
        exports: ['add', 'export const VERSION = 1;'],
        manifestDeps: { zod: '^4.0.0' },
      },
      emptyDelta,
      tsPack,
      'packages/ts1',
    );
    const indexTs = await readFile(join(dir, 'packages/ts1', tsPack.unitRootBarrels[0]!), 'utf-8');
    expect(indexTs).toContain("export * from './math.js';");
    expect(indexTs).toContain('export { add };');
    expect(indexTs).toContain('export const VERSION = 1;');
    const pkgJson = JSON.parse(await readFile(join(dir, 'packages/ts1/package.json'), 'utf-8')) as {
      dependencies: Record<string, string>;
    };
    expect(pkgJson.dependencies['zod']).toBe('^4.0.0');

    // TypeScript pack skips cleanly when package.json absent
    await applyDeclarativeWiring(
      dir,
      { manifestDeps: { chalk: '^6.0.0' } },
      emptyDelta,
      tsPack,
      'packages/no-pkg',
    );

    // 3. Python pack (generic branch)
    const pyPack = resolveTargetLanguagePack('python');
    await applyDeclarativeWiring(
      dir,
      { modules: ['utils'], exports: ['from .utils import helper'] },
      emptyDelta,
      pyPack,
      'py_pkg',
    );
    const pyInit = await readFile(join(dir, 'py_pkg', pyPack.unitRootBarrels[0]!), 'utf-8');
    expect(pyInit).toContain('// module: utils');
    expect(pyInit).toContain('from .utils import helper');
  });

  it('converts AuditorOutput to GateResult and evaluates shouldSkipContracts across all branches', () => {
    const res = auditorOutputToGateResult('unit-audit:u1', 2, 'a'.repeat(40), 15, {
      passed: false,
      summary: 'Found issue',
      coverage: { checkedFiles: ['src/a.rs'], checkedSymbols: ['fn_a'] },
      findings: [{ id: 'f1', severity: 'major', category: 'parity', message: 'mismatch' }],
    });
    expect(res.passed).toBe(false);
    expect(res.evidence?.['status']).toBe('failed');
    expect(res.evidence?.['checkedFiles']).toEqual(['src/a.rs']);

    const baseUnit = { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['a.c'], dependsOn: [] };
    expect(shouldSkipContracts({ units: [baseUnit] }, 2, 0, true)).toBe(true);
    expect(shouldSkipContracts({ units: [baseUnit] }, 2, 0, false)).toBe(false);
    expect(shouldSkipContracts({ units: [baseUnit, { ...baseUnit, id: 'u2' }] }, 2, 0, true)).toBe(false);
    expect(shouldSkipContracts({ units: [baseUnit] }, 2, 1, true)).toBe(false);
    expect(shouldSkipContracts({ units: [baseUnit] }, 6, 0, true)).toBe(false);
    expect(shouldSkipContracts({ units: [{ ...baseUnit, externalContract: 'C ABI' }] }, 2, 0, true)).toBe(false);
    expect(shouldSkipContracts({ units: [{ ...baseUnit, isPublicBoundary: true }] }, 2, 0, true)).toBe(false);
    expect(
      shouldSkipContracts(
        { units: [baseUnit], cycleBreaks: [{ fromUnit: 'u1', toUnit: 'u1', contract: 'interface-extraction' }] },
        2,
        0,
        true,
      ),
    ).toBe(false);
  });
});

// ─── Pipeline Error & Edge-Case Flows ────────────────────────────────────────

describe('pipeline/runtime & stages edge-case flows', () => {
  it('supports dryRun, inspect() missing-ledger error, Stage 1 exhaustion, and Stage 2 build failure', async () => {
    const root = await makeTempDir('stage12-errors');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int a(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'edge-s12',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, skipContractsForTrivial: true, confinement: { enabled: false } },
    });

    const rtDry = new AamfV2Runtime(spec, { runId: 'run-dry' });
    await expect(rtDry.inspect('overview')).rejects.toThrow(/No AAMF run ledger/);
    const dryRes = await rtDry.run({ dryRun: true });
    expect(dryRes.status).toBe('dry-run');
    expect(dryRes.preflight).toBeDefined();

    // Stage 1: architect fails every repair round -> throws
    const rtArchFail = new AamfV2Runtime(spec, {
      runId: 'run-arch-fail',
      sandbox: createMockSandbox(async () => ({ fail: 'architect crashed' })),
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/a.c', symbol: 'a' }]),
    });
    await expect(rtArchFail.run()).rejects.toThrow(/Stage 1 architect failed/);

    // Stage 2: skeleton build failure -> throws
    const stateDir2 = join(root, 'state2');
    const spec2 = parseMigrationSpec({
      projectName: 'edge-s2-fail',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: join(root, 'target2'),
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir: stateDir2, skipContractsForTrivial: true, confinement: { enabled: false } },
    });
    const rtS2Fail = new AamfV2Runtime(spec2, {
      runId: 'run-s2-fail',
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: 'ok',
                outputFiles: [],
                units: [{ id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] }],
                patterns: '# P',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          return { json: { status: 'completed', summary: 'ok' } };
        },
        async (req) => {
          if (req.command === 'mock-build') {
            return { exitCode: 1, stdout: '', stderr: 'rustc error: skeleton compile failed', durationMs: 1, timedOut: false };
          }
          return undefined;
        },
      ),
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/a.c', symbol: 'a' }]),
    });
    await expect(rtS2Fail.run()).rejects.toThrow(/Stage 2 skeleton build verification failed/);
  });

  it('exercises cross-platform unverified build-profile obligation, adopt() via inline diff & patch file & failure rejection, and retry() invalid target + unit retry', async () => {
    const root = await makeTempDir('stage4-adopt-retry');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int a(int x) { return x + 1; }\n');

    const foreignPlatform = process.platform === 'win32' ? 'linux' : 'win32';
    const spec = parseMigrationSpec({
      projectName: 'edge-s4-ar',
      source: {
        path: sourceDir,
        language: 'c',
        buildProfiles: [
          { name: 'host-default', platform: process.platform },
          { name: 'foreign-ci', platform: foreignPlatform },
        ],
        assets: [{ path: 'assets/config.ini', kind: 'config' }],
        entryPoints: ['src/a.c'],
      },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, skipContractsForTrivial: true, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] },
    ];

    const sandbox = createMockSandbox(async (req) => {
      if (req.role === 'architect') {
        return {
          json: {
            status: 'completed',
            summary: 'plan',
            outputFiles: [],
            units,
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          },
        };
      }
      if (req.role === 'implementer') {
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/a.rs',
          'pub fn a(x: i32) -> i32 { x + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::a(1), 2); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'impl a',
            taskId: req.taskId!,
            implementedFiles: ['crates/u1/src/a.rs'],
            testFiles: ['crates/u1/src/a.rs'],
            dischargedPlaceholders: [],
          },
        };
      }
      if (req.role === 'auditor') {
        return {
          json: {
            status: 'completed',
            summary: 'audit ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/u1/src/a.rs'], checkedSymbols: ['a'] },
            findings: [],
          },
        };
      }
      if (req.role === 'e2e-tester') {
        await writeTargetFile(req.cwd, 'tests/e2e.rs', '#[test] fn e2e() { assert!(true); }\n');
        return {
          json: {
            status: 'completed',
            summary: 'e2e',
            suites: [{ name: 'e2e', filePath: 'tests/e2e.rs', coveredUnits: ['u1'], scenarios: ['s'] }],
          },
        };
      }
      if (req.role === 'doc-writer') {
        await writeTargetFile(req.cwd, 'README.md', '# Docs\n');
        return {
          json: {
            status: 'completed',
            summary: 'docs',
            documents: [{ path: 'README.md', kind: 'readme', title: 'README' }],
          },
        };
      }
      return { json: { status: 'completed', summary: 'ok' } };
    });

    const rt = new AamfV2Runtime(spec, {
      runId: 'run-edge-s4',
      sandbox,
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/a.c', symbol: 'a' }]),
    });

    // Foreign build-profile obligation is marked unverified -> assuranceLevel is 'unverified'
    const res = await rt.run();
    expect(res.status).toBe('completed');
    expect(res.stage4?.assuranceLevel).toBe('unverified');
    expect(res.stage4?.report.obligations.unverifiedBuildProfiles.map((o) => o.subject)).toEqual([
      'foreign-ci',
    ]);

    // adopt() with invalid input throws cleanly
    await expect(rt.adopt('not-a-ref-or-patch')).rejects.toThrow(/neither a valid Git commit ref/);

    // adopt() with inline unified diff succeeds and records an 'adopted' safe point
    const inlinePatch = [
      'diff --git a/README.md b/README.md',
      '--- a/README.md',
      '+++ b/README.md',
      '@@ -1 +1,2 @@',
      ' # Docs',
      '+Adopted inline note',
      '',
    ].join('\n');
    const adoptRes1 = await rt.adopt(inlinePatch, { safePointName: 'adopted-inline', message: 'inline fix' });
    expect(adoptRes1.safePoint.kind).toBe('adopted');
    expect(adoptRes1.authoredDelta.modified).toContain('README.md');

    // adopt() from patch file on disk that violates stub policy is REJECTED
    const badPatchPath = join(root, 'bad-stub.patch');
    await writeFile(
      badPatchPath,
      [
        'diff --git a/crates/u1/src/a.rs b/crates/u1/src/a.rs',
        '--- a/crates/u1/src/a.rs',
        '+++ b/crates/u1/src/a.rs',
        '@@ -1,2 +1,2 @@',
        '-pub fn a(x: i32) -> i32 { x + 1 }',
        '+pub fn a(_x: i32) -> i32 { todo!("broken stub") }',
        ' #[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::a(1), 2); } }',
        '',
      ].join('\n'),
      'utf-8',
    );
    await expect(rt.adopt(badPatchPath)).rejects.toThrow(/Adopt rejected/);

    // retry() with nonexistent target throws
    await expect(rt.retry('does-not-exist')).rejects.toThrow(/matches neither a task nor a unit/);

    // retry() targeting unit `u1` with guidance + model override re-executes `u1`
    const retryUnitRes = await rt.retry('u1', {
      guidance: 'Ensure overflow safety',
      model: 'claude-opus-4.5',
    });
    expect(retryUnitRes.status).toBe('completed');
    if (retryUnitRes.status === 'completed') {
      expect(retryUnitRes.invalidatedTaskIds.length).toBeGreaterThan(0);
    }
  });

  it('executes Stage 2 contract-designer concurrently across independent DAG units and repairs skeleton build errors', async () => {
    const root = await makeTempDir('stage2-parallel-dag');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/left.c'), 'int left_fn(int x) { return x + 1; }\n');
    await writeFile(join(sourceDir, 'src/right.c'), 'int right_fn(int x) { return x + 2; }\n');
    await writeFile(join(sourceDir, 'src/top.c'), 'int top_fn(int x) { return x + 3; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage2-par',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 8 },
      pipeline: { stateDir, skipContractsForTrivial: false, confinement: { enabled: false } },
    });

    let inFlight = 0;
    let maxInFlight = 0;
    const completedOrder: string[] = [];
    let buildAttempts = 0;
    let rightAttempts = 0;

    const rt = new AamfV2Runtime(spec, {
      runId: 'run-s2-par',
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: '4-unit diamond DAG',
                outputFiles: [],
                units: [
                  { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                  { id: 'left', name: 'Left', targetPath: 'crates/left', sourceFiles: ['src/left.c'], dependsOn: ['core'] },
                  { id: 'right', name: 'Right', targetPath: 'crates/right', sourceFiles: ['src/right.c'], dependsOn: ['core'] },
                  { id: 'top', name: 'Top', targetPath: 'crates/top', sourceFiles: ['src/top.c'], dependsOn: ['left', 'right'] },
                ],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.role === 'contract-designer') {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            const uid = req.unitId ?? 'unknown';
            // Give peer units time to overlap concurrently
            await new Promise((r) => setTimeout(r, 40));
            const outRel = `crates/${uid}/src/skeleton.rs`;
            await mkdir(join(req.cwd, `crates/${uid}/src`), { recursive: true });
            await writeFile(join(req.cwd, outRel), `pub fn ${uid}_fn(x: i32) -> i32 { todo!() }\n`);
            if (uid === 'right') {
              rightAttempts += 1;
              if (rightAttempts === 1) {
                inFlight -= 1;
                return { fail: 'missing aamf-json block' };
              }
            }
            completedOrder.push(uid);
            inFlight -= 1;
            return {
              json: {
                status: 'completed',
                unitId: uid,
                summary: `skeleton ${uid}`,
                outputFiles: [outRel],
                skeletonFiles: [outRel],
                taskTargetMappings: [{ taskId: `${uid}-t01`, ownedPaths: [outRel] }],
                placeholders: [{ filePath: outRel, symbol: `${uid}_fn`, description: `impl ${uid}_fn` }],
              },
            };
          }
          if (req.role === 'resolver') {
            return {
              json: {
                status: 'completed',
                summary: 'fixed skeleton',
                outputFiles: [],
                resolvedFindingIds: [],
                unresolvedFindingIds: [],
                modifiedFiles: [],
              },
            };
          }
          return { json: { status: 'completed', summary: 'ok' } };
        },
        async (req) => {
          if (req.command === 'mock-build') {
            buildAttempts += 1;
            if (buildAttempts === 1) {
              return { exitCode: 1, stdout: '', stderr: 'transient cross-crate typo', durationMs: 1, timedOut: false };
            }
            return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1, timedOut: false };
          }
          return undefined;
        },
      ),
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn' },
        { path: 'src/left.c', symbol: 'left_fn' },
        { path: 'src/right.c', symbol: 'right_fn' },
        { path: 'src/top.c', symbol: 'top_fn' },
      ]),
    });

    const res = await rt.run({ until: 'skeleton' });
    expect(res.status).toBe('completed');
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(rightAttempts).toBe(2);
    expect(completedOrder[0]).toBe('core');
    expect(completedOrder[completedOrder.length - 1]).toBe('top');
    expect(buildAttempts).toBe(2);
    expect(Object.keys(res.stage2?.skeletonInventory.unitFiles ?? {}).sort()).toEqual([
      'core',
      'left',
      'right',
      'top',
    ]);
  });

  it('wires Stage 1 giant-symbol submoduleSplits, Stage 2 SCC seam contracts, and Stage 3 deferredCycleDeps prompts', async () => {
    const baseDir = await makeTempDir('scc-and-splits');
    const sourceDir = join(baseDir, 'src-repo');
    const outputDir = join(baseDir, 'target');
    const stateDir = join(baseDir, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/mega.c'), 'int mega_exec(void) { return 0; }\n');
    await writeFile(join(sourceDir, 'src/scc_a.c'), 'int scc_a_fn(void) { return 0; }\n');
    await writeFile(join(sourceDir, 'src/scc_b.c'), 'int scc_b_fn(void) { return 0; }\n');

    const spec = parseMigrationSpec({
      projectName: 'scc-splits-e2e',
      source: { path: sourceDir, language: 'c' },
      target: { outputPath: outputDir, language: 'rust', commands: {} },
      agents: { concurrency: 2 },
      pipeline: {
        stateDir,
        skipContractsForTrivial: false,
        maxLinesPerTask: 250,
        coalesceSmallTasks: false,
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
    });

    const sourceIndexService: Pick<SourceIndexService, 'index'> = {
      async index(s: MigrationSpec): Promise<SourceIndexResult> {
        const dbPath = join(s.pipeline.stateDir, 'kb.db');
        await mkdir(dirname(dbPath), { recursive: true });
        const wdb = openDb(dbPath);
        try {
          wdb.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run(s.source.branch, 0);
          wdb.prepare('DELETE FROM symbol_refs').run();
          wdb.prepare('DELETE FROM symbols').run();
          wdb.prepare('DELETE FROM files').run();
          const insFile = wdb.prepare(
            `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, ?, 500, 'baseline', 0)`,
          );
          const fMega = Number(insFile.run('src/mega.c', s.source.branch, 'c').lastInsertRowid);
          const fSccA = Number(insFile.run('src/scc_a.c', s.source.branch, 'c').lastInsertRowid);
          const fSccB = Number(insFile.run('src/scc_b.c', s.source.branch, 'c').lastInsertRowid);
          const insSym = wdb.prepare(
            `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
             VALUES (?, ?, 'function', ?, ?, ?, 1, 'baseline', 0)`,
          );
          // Giant monolithic symbol: 400 lines (0..399 -> 1..400) > maxLinesPerTask (250)
          const sMega = Number(insSym.run(fMega, 'mega_exec', 0, 399, 'int mega_exec(void)').lastInsertRowid);
          // Oversized 2-file SCC: 200 + 200 = 400 lines > maxLinesPerTask (250)
          const sSccA = Number(insSym.run(fSccA, 'scc_a_fn', 0, 199, 'int scc_a_fn(void)').lastInsertRowid);
          const sSccB = Number(insSym.run(fSccB, 'scc_b_fn', 0, 199, 'int scc_b_fn(void)').lastInsertRowid);
          wdb.prepare(
            `INSERT INTO symbol_metrics (symbol_id, line_count, param_count, cyclomatic, max_nesting, layer, generation)
             VALUES (?, 400, 0, 95, 5, 'baseline', 0)`,
          ).run(sMega);
          const insCall = wdb.prepare(
            `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
             VALUES (?, ?, ?, ?, ?, 'direct', 'scip_definition', 'baseline', 0)`,
          );
          for (let i = 0; i < 16; i++) {
            insCall.run(sSccB, fSccB, sSccA, 'scc_a_fn', 10 + i);
          }
          insCall.run(sSccA, fSccA, sSccB, 'scc_b_fn', 12);
        } finally {
          wdb.close();
        }
        const rdb = openReadOnly(dbPath, { consumer: 'scc-splits-test' });
        const summary = buildCodebaseSummary(rdb, { branch: s.source.branch });
        const graph = extractSourceGraphSnapshot(rdb, { branch: s.source.branch, rootDir: sourceDir });
        rdb.close();
        return {
          dbPath,
          fingerprint: 'fp-scc-splits',
          summary,
          graph,
          fileSccs: graph.fileSccs,
          obligations: buildInitialObligations(s, graph),
          moduleDocsDir: join(s.pipeline.stateDir, 'analysis', 'module-docs'),
          mcpUrl: '',
          close: async () => undefined,
        };
      },
    };

    const capturedPrompts: { role: AgentRole; prompt: string; taskId?: string }[] = [];
    const rt = new AamfV2Runtime(spec, {
      runId: 'run-scc-splits',
      sandbox: createMockSandbox(async (req) => {
        capturedPrompts.push({ role: req.role, prompt: req.prompt, taskId: req.taskId });
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'Single engine unit with submoduleSplits',
              outputFiles: [],
              units: [
                {
                  id: 'engine',
                  name: 'Engine',
                  targetPath: 'crates/engine',
                  sourceFiles: ['src/mega.c', 'src/scc_a.c', 'src/scc_b.c'],
                  dependsOn: [],
                },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              submoduleSplits: {
                'src/mega.c': [
                  { name: 'mega part 1', targetPath: 'crates/engine/src/mega_p1.rs', startLine: 1, endLine: 200, symbols: ['mega_exec'] },
                  { name: 'mega part 2', targetPath: 'crates/engine/src/mega_p2.rs', startLine: 201, endLine: 400 },
                ],
              },
              risks: [],
            },
          };
        }
        if (req.role === 'contract-designer') {
          await writeTargetFile(req.cwd, 'crates/engine/src/scc_a.rs', 'pub fn scc_a_fn() -> i32 { todo!() }\n');
          await writeTargetFile(req.cwd, 'crates/engine/src/scc_b.rs', 'pub fn scc_b_fn() -> i32 { todo!() }\n');
          const tasksMatch = /### Provisional Unit Tasks \(Authoritative Ownership Mapping Required\)[\s\S]*?```json\n([\s\S]*?)\n```/.exec(req.prompt);
          const provisional = tasksMatch
            ? (JSON.parse(tasksMatch[1]!) as Array<{ taskId: string; suggestedOwnedPaths: string[] }>)
            : [];
          return {
            json: {
              status: 'completed',
              unitId: 'engine',
              summary: 'Compiled SCC seams',
              outputFiles: ['crates/engine/src/scc_a.rs', 'crates/engine/src/scc_b.rs'],
              skeletonFiles: ['crates/engine/src/scc_a.rs', 'crates/engine/src/scc_b.rs'],
              taskTargetMappings: provisional.map((t) => ({
                taskId: t.taskId,
                ownedPaths: t.suggestedOwnedPaths,
              })),
              placeholders: [],
            },
          };
        }
        if (req.role === 'implementer') {
          const targetSectionIdx = req.prompt.lastIndexOf('Owned Target Paths');
          const searchSlice = targetSectionIdx >= 0 ? req.prompt.slice(targetSectionIdx) : req.prompt;
          const targetMatch = searchSlice.match(/crates\/engine\/src\/[a-z0-9_]+\.rs/);
          const outFile = targetMatch?.[0] ?? 'crates/engine/src/scc_a.rs';
          await writeTargetFile(req.cwd, outFile, 'pub fn impl_fn() -> i32 { 1 }\n#[test] fn t() { assert_eq!(impl_fn(), 1); }\n');
          return {
            json: {
              status: 'completed',
              taskId: req.taskId ?? 'engine-t01',
              summary: 'Implemented',
              outputFiles: [outFile],
              implementedFiles: [outFile],
              testFiles: [outFile],
              dischargedPlaceholders: [],
            },
          };
        }
        if (req.role === 'auditor') {
          return {
            json: {
              status: 'completed',
              summary: 'Passed audit',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/engine/src/scc_a.rs'], checkedSymbols: ['scc_a_fn'] },
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
      backend: new MockAdapter(),
      sourceIndexService,
    });

    const res = await rt.run({ until: 'unit:engine' });
    expect(res.status).toBe('completed');

    // Stage 1 saw giant symbol & forwarded submoduleSplits
    const archPrompt = capturedPrompts.find((p) => p.role === 'architect')!.prompt;
    expect(archPrompt).toContain('Giant Monolithic Symbols (Consider submoduleSplits)');
    expect(archPrompt).toContain('mega_exec');
    expect(archPrompt).toContain('cyclomatic=95');
    expect(res.stage1?.proposal.submoduleSplits?.['src/mega.c']).toHaveLength(2);

    // Stage 2 saw both Intra-Unit SCC Seam Contracts and Requested Submodule Splits
    const cdPrompt = capturedPrompts.find((p) => p.role === 'contract-designer')!.prompt;
    expect(cdPrompt).toContain('Intra-Unit SCC Seam Contracts');
    expect(cdPrompt).toContain('scc_b_fn');
    expect(cdPrompt).toContain('Requested Submodule Splits');
    expect(cdPrompt).toContain('mega_p1.rs');

    // Stage 3 injected Deferred Cycle Seams into at least one implementer prompt
    const implPrompts = capturedPrompts.filter((p) => p.role === 'implementer');
    expect(implPrompts.some((p) => p.prompt.includes('Deferred Cycle Seams'))).toBe(true);

    // Live progress.md snapshot written during Stage 3
    const progressMd = await readFile(join(stateDir, 'progress.md'), 'utf-8');
    expect(progressMd).toContain('engine');
  });

  it('persists failed attempt trees across simulated crash/resume, restores only owned files & diagnostics, and clears ref on merge', async () => {
    const root = await makeTempDir('attempt-tree-resume');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_calc(int x) { return x + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'attempt-resume',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, skipContractsForTrivial: true, confinement: { enabled: false } },
      verification: { maxTaskRetries: 0, auditMode: 'risk-gated', sampleRate: 0 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/core.c', symbol: 'core_calc' },
    ]);

    // Run 1: fail test on attempt 1 (maxTaskRetries: 0 -> simulates crash/abort after attempt 1 fails)
    let failTest = true;
    let sawRunningSnapshot = false;
    const rt1 = new AamfV2Runtime(spec, {
      runId: 'run-att-resume',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: 'single unit',
                outputFiles: [],
                units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.role === 'implementer') {
            const progress = JSON.parse(await readFile(join(stateDir, 'progress.json'), 'utf-8')) as {
              currentStage: number;
              tasksRunning: number;
              activeWorkers: number;
            };
            sawRunningSnapshot = progress.currentStage === 3
              && progress.tasksRunning === 1 && progress.activeWorkers === 1;
            const outRel = 'crates/core/src/core.rs';
            await writeTargetFile(
              req.cwd,
              outRel,
              'pub fn core_calc(x: i32) -> i32 { x + 999 /* partial attempt 1 */ }\n#[test] fn t() { assert_eq!(core_calc(1), 2); }\n',
            );
            return {
              json: {
                status: 'completed',
                taskId: req.taskId ?? 'core-t01',
                summary: 'partial impl',
                outputFiles: [outRel],
                implementedFiles: [outRel],
                testFiles: [outRel],
                dischargedPlaceholders: [],
              },
            };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        },
        async (req) => {
          const isMockTest =
            req.command.includes('mock-test') || (req.args ?? []).some((a) => a.includes('mock-test'));
          if (isMockTest && failTest) {
            return {
              exitCode: 1,
              stdout: 'Compiling dependency\n'.repeat(80)
                + 'test t ... FAILED\nassertion left == right failed: left: 1000, right: 2\n',
              stderr: '',
              durationMs: 1,
              timedOut: false,
            };
          }
          return undefined;
        },
      ),
    });

    await expect(rt1.run({ until: 'unit:core' })).rejects.toThrow(/failed after 1 attempt/);
    expect(sawRunningSnapshot).toBe(true);
    expect(JSON.parse(await readFile(join(stateDir, 'progress.json'), 'utf-8'))).toMatchObject({
      activeWorkers: 0, tasksRunning: 0, tasksFailed: 1,
    });

    // Verify failed attempt tree was pinned in Git and recorded in SQLite
    const gitRepo = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-att-resume', autoInit: false });
    const ledgerCheck = new RunLedger(join(stateDir, 'run.db'));
    let persistedTaskId = '';
    let persistedTree = '';
    try {
      const tasks = ledgerCheck.listTasks();
      expect(tasks).toHaveLength(1);
      persistedTaskId = tasks[0]!.taskId;
      const latest = ledgerCheck.getLatestAttempt(persistedTaskId, 0);
      expect(latest?.status).toBe('failed');
      expect(latest?.authoredTree).toBeDefined();
      persistedTree = latest!.authoredTree!;
      expect(latest?.diagnostic?.['ownedPaths']).toContain('crates/core/src/core.rs');
      expect(latest?.diagnostic?.['commandOutput']).toContain('left: 1000, right: 2');
    } finally {
      ledgerCheck.close();
    }
    expect(await gitRepo.getRef(gitRepo.attemptRef(persistedTaskId))).toBeDefined();

    // Run 2 (resume): verify owned file from persisted tree is materialized on disk BEFORE implementer writes,
    // INFO log reports resuming from persisted failed attempt tree, and pinned ref is cleared on merge!
    failTest = false;
    const infoLogs: string[] = [];
    const logger = new Logger({ logDir: join(stateDir, 'logs'), level: 'info', console: false });
    const origInfo = logger.info.bind(logger);
    logger.info = (msg: string, data?: Record<string, unknown>) => {
      infoLogs.push(msg);
      origInfo(msg, data);
    };

    let restoredContentOnDisk = '';
    let resumeImplementerPrompt = '';
    const rt2 = new AamfV2Runtime(spec, {
      runId: 'run-att-resume',
      logger,
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'implementer') {
          const outRel = 'crates/core/src/core.rs';
          restoredContentOnDisk = await readFile(join(req.cwd, outRel), 'utf-8');
          resumeImplementerPrompt = req.prompt;
          await writeTargetFile(
            req.cwd,
            outRel,
            'pub fn core_calc(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(core_calc(1), 2); }\n',
          );
          return {
            json: {
              status: 'completed',
              taskId: req.taskId ?? persistedTaskId,
              summary: 'fixed impl',
              outputFiles: [outRel],
              implementedFiles: [outRel],
              testFiles: [outRel],
              dischargedPlaceholders: [],
            },
          };
        }
        if (req.role === 'auditor') {
          return {
            json: {
              status: 'completed',
              summary: 'audit ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_calc'] },
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const resumed = await rt2.resume({ until: 'unit:core' });
    expect(resumed.status).toBe('completed');
    expect(restoredContentOnDisk).toContain('partial attempt 1');
    expect(resumeImplementerPrompt).toContain('Prior Attempt Materialized');
    expect(resumeImplementerPrompt).toContain('left: 1000, right: 2');
    expect(infoLogs.some((m) => m.includes(`Resuming task "${persistedTaskId}" from persisted failed attempt tree (${persistedTree.slice(0, 12)})`))).toBe(true);
    expect(await gitRepo.getRef(gitRepo.attemptRef(persistedTaskId))).toBeUndefined();
  });

  it('routes localized attempt-2 fix to balanced model, escalates attempt-3 back to frontier, and injects Stage 2 pre-sliced Lore boundary context', async () => {
    const root = await makeTempDir('localized-retry-and-boundary');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/base.c'), 'int base_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/heavy.c'), 'int heavy_fn(int x) { return base_fn(x) + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'localized-boundary',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: {
        runtime: 'replay',
        concurrency: 1,
        tiers: {
          fast: { model: 'fast-m', effort: 'low' },
          balanced: { model: 'balanced-m', effort: 'medium' },
          frontier: { model: 'frontier-m', effort: 'high' },
        },
        retryEscalation: { onAttempt: 2, tier: 'frontier', effort: 'max' },
      },
      pipeline: { stateDir, skipContractsForTrivial: false, maxLinesPerTask: 300, confinement: { enabled: false } },
      verification: { maxTaskRetries: 2, auditMode: 'every-task', sampleRate: 0 },
    });

    // Source index with cross-unit call edge heavy_fn -> base_fn and high complexity on heavy_fn so difficulty === 'high'
    const sourceIndexService: Pick<SourceIndexService, 'index'> = {
      async index(s: MigrationSpec): Promise<SourceIndexResult> {
        const dbPath = join(s.pipeline.stateDir, 'kb.db');
        await mkdir(dirname(dbPath), { recursive: true });
        const wdb = openDb(dbPath);
        try {
          wdb.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run(s.source.branch, 0);
          wdb.prepare('DELETE FROM symbol_refs').run();
          wdb.prepare('DELETE FROM symbols').run();
          wdb.prepare('DELETE FROM files').run();
          const insFile = wdb.prepare(
            `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, 'c', 500, 'baseline', 0)`,
          );
          const fBase = Number(insFile.run('src/base.c', s.source.branch).lastInsertRowid);
          const fHeavy = Number(insFile.run('src/heavy.c', s.source.branch).lastInsertRowid);
          const insSym = wdb.prepare(
            `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
             VALUES (?, ?, 'function', ?, ?, ?, 1, 'baseline', 0)`,
          );
          const sBase = Number(insSym.run(fBase, 'base_fn', 0, 15, 'int base_fn(int x)').lastInsertRowid);
          // 290 lines + cyclomatic=200 + max_nesting=8 + public boundary -> classified as difficulty='high' (frontier)
          const sHeavy = Number(insSym.run(fHeavy, 'heavy_fn', 0, 289, 'int heavy_fn(int x)').lastInsertRowid);
          wdb.prepare(
            `INSERT INTO symbol_metrics (symbol_id, line_count, param_count, cyclomatic, max_nesting, layer, generation)
             VALUES (?, 290, 1, 200, 8, 'baseline', 0)`,
          ).run(sHeavy);
          wdb.prepare(
            `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
             VALUES (?, ?, ?, 'base_fn', 5, 'direct', 'scip_definition', 'baseline', 0)`,
          ).run(sHeavy, fHeavy, sBase);
        } finally {
          wdb.close();
        }
        const rdb = openReadOnly(dbPath, { consumer: 'localized-test' });
        const summary = buildCodebaseSummary(rdb, { branch: s.source.branch });
        const graph = extractSourceGraphSnapshot(rdb, { branch: s.source.branch, rootDir: sourceDir });
        rdb.close();
        return {
          dbPath,
          fingerprint: 'fp-localized',
          summary,
          graph,
          fileSccs: graph.fileSccs,
          obligations: buildInitialObligations(s, graph),
          moduleDocsDir: join(s.pipeline.stateDir, 'analysis', 'module-docs'),
          mcpUrl: '',
          close: async () => undefined,
        };
      },
    };

    const recordedModels: Array<{ role: AgentRole; unitId?: string; attempt: number; model: string; effort?: string }> = [];
    const contractPrompts = new Map<string, string>();
    let heavyImplCalls = 0;
    let heavyAuditCalls = 0;
    let restoredProgressOnResume = false;

    class RecordingAdapter extends MockAdapter {
      override buildCommand(req: BackendCommandRequest): BackendCommandSpec {
        recordedModels.push({
          role: req.role,
          ...(req.unitId ? { unitId: req.unitId } : {}),
          attempt: req.attempt ?? 1,
          model: req.model.model,
          ...(req.model.effort ? { effort: req.model.effort } : {}),
        });
        return super.buildCommand(req);
      }
    }

    const rt = new AamfV2Runtime(spec, {
      runId: 'run-loc-bnd',
      backend: new RecordingAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: '2-unit DAG',
                outputFiles: [],
                units: [
                  { id: 'base', name: 'Base', targetPath: 'crates/base', sourceFiles: ['src/base.c'], dependsOn: [] },
                  { id: 'heavy', name: 'Heavy', targetPath: 'crates/heavy', sourceFiles: ['src/heavy.c'], dependsOn: ['base'], isPublicBoundary: true },
                ],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.role === 'contract-designer') {
            const uid = req.unitId ?? 'base';
            contractPrompts.set(uid, req.prompt);
            const outRel = `crates/${uid}/src/${uid}.rs`;
            await writeTargetFile(req.cwd, outRel, `pub fn ${uid}_fn(x: i32) -> i32 { todo!() }\n`);
            return {
              json: {
                status: 'completed',
                unitId: uid,
                summary: `skeleton ${uid}`,
                outputFiles: [outRel],
                skeletonFiles: [outRel],
                taskTargetMappings: [{ taskId: `${uid}-t01`, ownedPaths: [outRel] }],
                placeholders: [],
              },
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId ?? 'base';
            if (uid === 'heavy') {
              heavyImplCalls += 1;
              if (heavyImplCalls === 1) {
                const progress = JSON.parse(await readFile(join(spec.pipeline.stateDir, 'progress.json'), 'utf-8')) as {
                  tasksCompleted: number;
                  unitsCertified: number;
                };
                restoredProgressOnResume = progress.tasksCompleted === 1 && progress.unitsCertified === 1;
              }
            }
            const outRel = `crates/${uid}/src/${uid}.rs`;
            await writeTargetFile(
              req.cwd,
              outRel,
              `pub fn ${uid}_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(${uid}_fn(1), 2); }\n`,
            );
            return {
              json: {
                status: 'completed',
                taskId: req.taskId ?? `${uid}-t01`,
                summary: `impl ${uid}`,
                outputFiles: [outRel],
                implementedFiles: [outRel],
                testFiles: [outRel],
                dischargedPlaceholders: [],
              },
            };
          }
          if (req.role === 'auditor') {
            if (req.unitId === 'heavy' && req.taskId) {
              heavyAuditCalls += 1;
              // On attempt 2, fail audit with 3 findings -> attempt 3 must escalate back to frontier
              if (heavyAuditCalls === 1) {
                return {
                  json: {
                    status: 'completed',
                    summary: '3 audit findings',
                    outputFiles: [],
                    passed: false,
                    coverage: { checkedFiles: ['crates/heavy/src/heavy.rs'], checkedSymbols: ['heavy_fn'] },
                    findings: [
                      { id: 'f1', severity: 'critical', category: 'parity', message: 'issue 1' },
                      { id: 'f2', severity: 'major', category: 'parity', message: 'issue 2' },
                      { id: 'f3', severity: 'major', category: 'parity', message: 'issue 3' },
                    ],
                  },
                };
              }
            }
            const uid = req.unitId ?? 'base';
            return {
              json: {
                status: 'completed',
                summary: 'audit ok',
                outputFiles: [],
                passed: true,
                coverage: { checkedFiles: [`crates/${uid}/src/${uid}.rs`], checkedSymbols: [`${uid}_fn`] },
                findings: [],
              },
            };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        },
        async (req) => {
          // Fail mock-test ONLY on heavy's attempt 1 -> localized command failure!
          const isMockTest =
            req.command.includes('mock-test') || (req.args ?? []).some((a) => a.includes('mock-test'));
          if (isMockTest && heavyImplCalls === 1) {
            return {
              exitCode: 1,
              stdout: 'test t ... FAILED\n',
              stderr: '',
              durationMs: 1,
              timedOut: false,
            };
          }
          return undefined;
        },
      ),
    });

    await rt.run({ until: 'unit:base' });
    const res = await rt.resume({ until: 'unit:heavy' });
    expect(res.status).toBe('completed');
    expect(restoredProgressOnResume).toBe(true);

    // Stage 2 injected Pre-Sliced Cross-Unit Boundary Context ($0 Lore) for both base (inbound) and heavy (outbound + upstream skeleton)
    expect(contractPrompts.get('base')).toContain('Pre-Sliced Cross-Unit Boundary Context ($0 Lore)');
    expect(contractPrompts.get('base')).toContain('base_fn');
    expect(contractPrompts.get('heavy')).toContain('Pre-Sliced Cross-Unit Boundary Context ($0 Lore)');
    expect(contractPrompts.get('heavy')).toContain('crates/base/src/base.rs');
    expect(contractPrompts.get('heavy')).toContain('int base_fn(int x)');

    // Stage 3 model routing for frontier-difficulty `heavy` task:
    // attempt 1 -> frontier-m (high), attempt 2 (localized test failure) -> balanced-m (max), attempt 3 -> frontier-m (max)
    const heavyImplModels = recordedModels.filter((m) => m.role === 'implementer' && m.unitId === 'heavy');
    expect(heavyImplModels.map((m) => [m.attempt, m.model, m.effort])).toEqual([
      [1, 'frontier-m', 'high'],
      [2, 'balanced-m', 'max'],
      [3, 'frontier-m', 'max'],
    ]);
  });

  it('retries Stage 2 contract-designer on ownership violations, forwards facadeFiles to Stage 3, and retires stale placeholder obligations on re-freeze', async () => {
    const root = await makeTempDir('stage2-ownership-retry');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage2-ownership-retry',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, skipContractsForTrivial: false, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/core.c', symbol: 'core_fn' },
    ]);

    let contractAttempts = 0;
    let retryPromptSawViolation = false;
    let implPromptSawFacade = false;

    const rt = new AamfV2Runtime(spec, {
      runId: 'run-own-retry',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'single unit',
              outputFiles: [],
              units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'contract-designer') {
          contractAttempts += 1;
          await writeTargetFile(req.cwd, 'crates/core/src/types.rs', 'pub struct CoreCtx;\n');
          await writeTargetFile(req.cwd, 'crates/core/src/core_impl.rs', 'pub fn core_fn(x: i32) -> i32 { todo!() }\n');
          if (contractAttempts === 1) {
            // Attempt 1 omits taskTargetMappings and facadeFiles -> deterministic ownership check must reject & retry!
            return {
              json: {
                status: 'completed',
                unitId: 'core',
                summary: 'missing mappings',
                outputFiles: ['crates/core/src/types.rs', 'crates/core/src/core_impl.rs'],
                skeletonFiles: ['crates/core/src/types.rs', 'crates/core/src/core_impl.rs'],
                placeholders: [{ filePath: 'crates/core/src/core_impl.rs', symbol: 'core_fn', description: 'impl core_fn' }],
              },
            };
          }
          retryPromptSawViolation =
            req.prompt.includes('unmapped-task')
            && req.prompt.includes('placeholder-unowned')
            && req.prompt.includes('unowned-skeleton-file');
          return {
            json: {
              status: 'completed',
              unitId: 'core',
              summary: 'complete ownership mappings',
              outputFiles: ['crates/core/src/types.rs', 'crates/core/src/core_impl.rs'],
              skeletonFiles: ['crates/core/src/types.rs', 'crates/core/src/core_impl.rs'],
              facadeFiles: ['crates/core/src/types.rs'],
              taskTargetMappings: [
                {
                  taskId: 'core-t01',
                  ownedPaths: ['crates/core/src/core_impl.rs'],
                  facadeFiles: ['crates/core/src/types.rs'],
                },
              ],
              placeholders: [
                {
                  filePath: 'crates/core/src/core_impl.rs',
                  symbol: 'core_fn',
                  description: 'impl core_fn',
                  ownerTaskId: 'core-t01',
                },
              ],
            },
          };
        }
        if (req.role === 'implementer') {
          implPromptSawFacade = req.prompt.includes('Read-Only Facade Files') && req.prompt.includes('crates/core/src/types.rs');
          const outRel = 'crates/core/src/core_impl.rs';
          await writeTargetFile(
            req.cwd,
            outRel,
            'pub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(core_fn(1), 2); }\n',
          );
          return {
            json: {
              status: 'completed',
              taskId: req.taskId ?? 'core-t01',
              summary: 'implemented',
              outputFiles: [outRel],
              implementedFiles: [outRel],
              testFiles: [outRel],
              dischargedPlaceholders: ['core_fn'],
            },
          };
        }
        if (req.role === 'auditor') {
          return {
            json: {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/core_impl.rs'], checkedSymbols: ['core_fn'] },
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    // Run through skeleton first -> should retry contract-designer once and pass
    const skelRes = await rt.run({ until: 'skeleton' });
    expect(skelRes.status).toBe('completed');
    expect(contractAttempts).toBe(2);
    expect(retryPromptSawViolation).toBe(true);

    // Seed a stale skeleton-placeholder obligation from a simulated older plan, rewind to plan, and re-run Stage 2
    const ledgerCheck = new RunLedger(join(stateDir, 'run.db'));
    try {
      ledgerCheck.upsertObligation(0, {
        id: 'skeleton-placeholder:core:crates/core/src/old_stale.rs:stale_fn',
        kind: 'skeleton-placeholder',
        subject: 'crates/core/src/old_stale.rs#stale_fn',
        ownerTaskId: 'core-t01',
        unitId: 'core',
        status: 'open',
      });
    } finally {
      ledgerCheck.close();
    }

    const refrozen = await rt.resume({ fromSafePoint: 'plan', until: 'unit:core' });
    expect(refrozen.status).toBe('completed');
    expect(implPromptSawFacade).toBe(true);

    const ledgerAfter = new RunLedger(join(stateDir, 'run.db'));
    try {
      const allObs = ledgerAfter.listObligations();
      const skelObs = allObs.filter((o) => o.kind === 'skeleton-placeholder');
      expect(skelObs).toHaveLength(1);
      expect(skelObs[0]?.subject).toBe('crates/core/src/core_impl.rs#core_fn');
      expect(skelObs[0]?.status).toBe('discharged');
      // Stage 0 source-file obligation is still preserved
      expect(allObs.filter((o) => o.kind === 'source-file')).toHaveLength(1);
    } finally {
      ledgerAfter.close();
    }
  });

  it('applies controlled Stage 3 contractAmendment via serialized resolver, refreshes Layer 2 skeletons, and rejects protected manifest amendments', async () => {
    const root = await makeTempDir('stage3-contract-amend');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage3-contract-amend',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-workspace-build', test: 'mock-test', unitBuild: 'mock-unit-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, skipContractsForTrivial: false, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 3 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/core.c', symbol: 'core_fn' },
    ]);

    let implCalls = 0;
    let resolverCalls = 0;
    let workspaceBuildRanForAmend = false;
    let implSawUpdatedLayer2 = false;
    let implSawAmendedFileOnDisk = false;

    const rt = new AamfV2Runtime(spec, {
      runId: 'run-contract-amend',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: 'single unit',
                outputFiles: [],
                units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.role === 'contract-designer') {
            await writeTargetFile(req.cwd, 'crates/core/src/facade.rs', 'pub struct Api;\n');
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { todo!() }\n');
            return {
              json: {
                status: 'completed',
                unitId: 'core',
                summary: 'initial skeleton',
                outputFiles: ['crates/core/src/facade.rs', 'crates/core/src/core.rs'],
                skeletonFiles: ['crates/core/src/facade.rs', 'crates/core/src/core.rs'],
                facadeFiles: ['crates/core/src/facade.rs'],
                taskTargetMappings: [
                  {
                    taskId: 'core-t01',
                    ownedPaths: ['crates/core/src/core.rs'],
                    facadeFiles: ['crates/core/src/facade.rs'],
                  },
                ],
                placeholders: [
                  { filePath: 'crates/core/src/core.rs', symbol: 'core_fn', description: 'impl core_fn', ownerTaskId: 'core-t01' },
                ],
              },
            };
          }
          if (req.role === 'implementer') {
            implCalls += 1;
            if (implCalls === 1) {
              // Attempt 1 tries to amend a protected manifest -> must be rejected without calling resolver!
              return {
                json: {
                  status: 'needs-review',
                  taskId: req.taskId ?? 'core-t01',
                  summary: 'Attempted disallowed manifest amendment',
                  outputFiles: [],
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  contractAmendment: {
                    targetFiles: ['crates/core/Cargo.toml'],
                    reason: 'bad manifest request',
                    proposedChange: 'edit Cargo.toml',
                  },
                },
              };
            }
            if (implCalls === 2) {
              // Attempt 2 requests valid internal facade amendment
              return {
                json: {
                  status: 'needs-review',
                  taskId: req.taskId ?? 'core-t01',
                  summary: 'Need weak handle accessor on Api facade',
                  outputFiles: [],
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  contractAmendment: {
                    targetFiles: ['crates/core/src/facade.rs'],
                    reason: 'Api facade lacks weak handle accessor needed for runtime lookup',
                    proposedChange: 'Add pub fn weak_handle(&self) -> usize on Api',
                  },
                },
              };
            }
            // Attempt 3 sees the amended facade BOTH in Layer 2 prompt AND on disk!
            implSawUpdatedLayer2 = req.prompt.includes('pub fn weak_handle(&self) -> usize');
            const facadeContent = await readFile(join(req.cwd, 'crates/core/src/facade.rs'), 'utf-8');
            implSawAmendedFileOnDisk = facadeContent.includes('pub fn weak_handle(&self) -> usize');
            await writeTargetFile(
              req.cwd,
              'crates/core/src/core.rs',
              'pub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(core_fn(1), 2); }\n',
            );
            return {
              json: {
                status: 'completed',
                taskId: req.taskId ?? 'core-t01',
                summary: 'implemented against amended facade',
                outputFiles: ['crates/core/src/core.rs'],
                implementedFiles: ['crates/core/src/core.rs'],
                testFiles: ['crates/core/src/core.rs'],
                dischargedPlaceholders: ['core_fn'],
              },
            };
          }
          if (req.role === 'resolver') {
            resolverCalls += 1;
            await writeTargetFile(
              req.cwd,
              'crates/core/src/facade.rs',
              'pub struct Api;\nimpl Api { pub fn weak_handle(&self) -> usize { 1 } }\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'Amended Api facade with weak_handle',
                outputFiles: ['crates/core/src/facade.rs'],
                resolvedFindingIds: [],
                unresolvedFindingIds: [],
                modifiedFiles: ['crates/core/src/facade.rs'],
              },
            };
          }
          if (req.role === 'auditor') {
            return {
              json: {
                status: 'completed',
                summary: 'audit ok',
                outputFiles: [],
                passed: true,
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [],
              },
            };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        },
        async (req) => {
          if (req.command.includes('mock-workspace-build') && resolverCalls > 0) {
            workspaceBuildRanForAmend = true;
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('completed');
    expect(implCalls).toBe(3);
    // Attempt 1's protected Cargo.toml amendment was rejected before invoking resolver; Attempt 2 ran resolver once
    expect(resolverCalls).toBe(1);
    expect(workspaceBuildRanForAmend).toBe(true);
    expect(implSawUpdatedLayer2).toBe(true);
    expect(implSawAmendedFileOnDisk).toBe(true);
  });

  it('grants bounded unit-gate progress refinement when prior audit findings are all resolved, but fails promptly on repeating findings', async () => {
    const runScenario = async (repeatSameFinding: boolean) => {
      const root = await makeTempDir(repeatSameFinding ? 'unit-gate-stuck' : 'unit-gate-progress');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

      const spec = parseMigrationSpec({
        projectName: 'unit-gate-refinement',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
        },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, skipContractsForTrivial: true, confinement: { enabled: false } },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxUnitRetries: 1 },
      });

      let unitAuditCalls = 0;
      let sawCompleteSweepPrompt = false;
      let sawPriorUnitFindings = false;

      const rt = new AamfV2Runtime(spec, {
        runId: repeatSameFinding ? 'run-ug-stuck' : 'run-ug-prog',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: 'single unit',
                outputFiles: [],
                units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.role === 'implementer') {
            const outRel = 'crates/core/src/core.rs';
            await writeTargetFile(req.cwd, outRel, 'pub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(core_fn(1), 2); }\n');
            return {
              json: {
                status: 'completed',
                taskId: req.taskId ?? 'core-t01',
                summary: 'impl',
                outputFiles: [outRel],
                implementedFiles: [outRel],
                testFiles: [outRel],
                dischargedPlaceholders: [],
              },
            };
          }
          if (req.role === 'auditor') {
            // Unit gate audit has no taskId
            if (!req.taskId) {
              unitAuditCalls += 1;
              if (unitAuditCalls === 1) {
                sawCompleteSweepPrompt = req.prompt.includes('complete sweep of all files in this unit');
                return {
                  json: {
                    status: 'completed',
                    summary: 'found bug_a',
                    outputFiles: [],
                    passed: false,
                    coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                    findings: [{ id: 'parity:crates/core/src/core.rs:bug_a', severity: 'critical', category: 'parity', message: 'bug_a defect', filePath: 'crates/core/src/core.rs', line: 1 }],
                  },
                };
              }
              if (unitAuditCalls === 2) {
                sawPriorUnitFindings = req.prompt.includes('Prior Unit Gate Audit Findings') && req.prompt.includes('bug_a defect');
                const id = repeatSameFinding
                  ? 'parity:crates/core/src/core.rs:bug_a'
                  : 'parity:crates/core/src/core.rs:bug_b';
                const message = repeatSameFinding ? 'bug_a defect' : 'bug_b defect';
                return {
                  json: {
                    status: 'completed',
                    summary: repeatSameFinding ? 'bug_a still open' : 'bug_a fixed, found bug_b',
                    outputFiles: [],
                    passed: false,
                    coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                    findings: [{ id, severity: 'critical', category: 'parity', message, filePath: 'crates/core/src/core.rs', line: 1 }],
                  },
                };
              }
            }
            return {
              json: {
                status: 'completed',
                summary: 'passed',
                outputFiles: [],
                passed: true,
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [],
              },
            };
          }
          if (req.role === 'resolver') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', `// repair ${unitAuditCalls}\npub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(core_fn(1), 2); }\n`);
            return {
              json: {
                status: 'completed',
                summary: 'repaired',
                outputFiles: ['crates/core/src/core.rs'],
                resolvedFindingIds: [],
                unresolvedFindingIds: [],
                modifiedFiles: ['crates/core/src/core.rs'],
              },
            };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        }),
      });

      return { rt, getStats: () => ({ unitAuditCalls, sawCompleteSweepPrompt, sawPriorUnitFindings }) };
    };

    // 1. Strict forward progress (bug_a -> bug_b -> pass) grants 1 progress refinement round and certifies
    const progressing = await runScenario(false);
    const okRes = await progressing.rt.run({ until: 'unit:core' });
    expect(okRes.status).toBe('completed');
    expect(progressing.getStats()).toEqual({
      unitAuditCalls: 3,
      sawCompleteSweepPrompt: true,
      sawPriorUnitFindings: true,
    });

    // 2. Repeating the same unresolved finding gets NO extension and fails after baseMaxAttempts (2)
    const stuck = await runScenario(true);
    await expect(stuck.rt.run({ until: 'unit:core' })).rejects.toThrow(/Unit gate "core" failed after 2 attempt/);
    expect(stuck.getStats().unitAuditCalls).toBe(2);
  });

  it('enables TargetIndexService by default for non-replay runtimes, registers loopback port on SandboxService, and degrades gracefully on start error', async () => {
    const root = await makeTempDir('target-index-default');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int a(int x) { return x; }\n');

    class SpySandboxService extends SandboxService {
      readonly delegate: SandboxExecutor;
      constructor(delegate: SandboxExecutor) {
        super({
          confinementEnabled: false,
          protectedRoots: {
            operatorRoot: targetDir,
            gitDir: join(targetDir, '.git'),
            stateDir,
            sourceRoot: sourceDir,
          },
          scratchBaseDir: join(stateDir, 'sandbox-scratch'),
        });
        this.delegate = delegate;
      }
      override exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
        return this.delegate.exec(req);
      }
    }

    const makeRuntimeSpec = (runtime: 'copilot' | 'replay', subStateDir: string) =>
      parseMigrationSpec({
        projectName: 'tidx-default',
        source: { path: sourceDir, language: 'c' },
        target: { outputPath: targetDir, language: 'rust', commands: {} },
        agents: { runtime, concurrency: 1 },
        pipeline: { stateDir: subStateDir, skipContractsForTrivial: true, confinement: { enabled: false } },
        verification: { auditMode: 'risk-gated', sampleRate: 0 },
      });

    const makeAgentDelegate = (): SandboxExecutor =>
      createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '1 unit',
              outputFiles: [],
              units: [{ id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          await writeTargetFile(req.cwd, 'crates/u1/src/a.rs', 'pub fn a(x: i32) -> i32 { x }\n#[test] fn t() { assert_eq!(a(1), 1); }\n');
          return {
            json: {
              status: 'completed',
              taskId: req.taskId ?? 'u1-t01',
              summary: 'done',
              outputFiles: ['crates/u1/src/a.rs'],
              implementedFiles: ['crates/u1/src/a.rs'],
              testFiles: ['crates/u1/src/a.rs'],
              dischargedPlaceholders: [],
            },
          };
        }
        if (req.role === 'auditor') {
          return {
            json: {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/a.rs'], checkedSymbols: ['a'] },
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      });

    // 1. Non-replay runtime ('copilot') enables TargetIndexService by default, registers loopback port, and closes cleanly
    let serverStarts = 0;
    let serverStops = 0;
    const seenMcpTargetUrls: Array<string | undefined> = [];
    class McpCapturingAdapter extends MockAdapter {
      override buildCommand(req: BackendCommandRequest): BackendCommandSpec {
        if (req.role === 'implementer') {
          seenMcpTargetUrls.push(req.mcpServers?.['aamf-kb-target']?.url);
        }
        return super.buildCommand(req);
      }
    }

    const spySandbox = new SpySandboxService(makeAgentDelegate());
    const addPortSpy = vi.spyOn(spySandbox, 'addAllowedLoopbackPort');
    const rtCopilot = new AamfV2Runtime(makeRuntimeSpec('copilot', stateDir), {
      runId: 'run-tidx-copilot',
      sandbox: spySandbox,
      backend: new McpCapturingAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/a.c', symbol: 'a' }]),
      targetIndexOptions: {
        builderFactory: async (stagingPath) => ({
          async build() {
            await writeFile(stagingPath, 'db', 'utf-8');
          },
          async update() {
            await writeFile(stagingPath, 'db-updated', 'utf-8');
          },
        }),
        serverFactory: () => ({
          url: 'http://127.0.0.1:41234/mcp',
          async start() {
            serverStarts += 1;
          },
          async stop() {
            serverStops += 1;
          },
        }),
      },
    });

    const copilotRes = await rtCopilot.run({ until: 'unit:u1' });
    expect(copilotRes.status).toBe('completed');
    expect(serverStarts).toBeGreaterThanOrEqual(1);
    expect(serverStops).toBeGreaterThanOrEqual(1);
    expect(addPortSpy).toHaveBeenCalledWith(41234);
    expect(seenMcpTargetUrls).toContain('http://127.0.0.1:41234/mcp');

    // 2. When targetIndex.start() throws, Stage 3 logs a warning and still succeeds
    const stateDir2 = join(root, 'state-fail-start');
    const rtWarn = new AamfV2Runtime(makeRuntimeSpec('copilot', stateDir2), {
      runId: 'run-tidx-warn',
      sandbox: makeAgentDelegate(),
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/a.c', symbol: 'a' }]),
      targetIndexOptions: {
        builderFactory: async () => ({
          async build() {
            throw new Error('simulated port bind failure');
          },
          async update() {},
        }),
      },
    });
    const warnRes = await rtWarn.run({ until: 'unit:u1' });
    expect(warnRes.status).toBe('completed');

    // 3. Replay runtime keeps TargetIndexService disabled by default unless explicitly opted in
    let replayServerStarts = 0;
    const stateDir3 = join(root, 'state-replay-default');
    const rtReplay = new AamfV2Runtime(makeRuntimeSpec('replay', stateDir3), {
      runId: 'run-tidx-replay',
      sandbox: makeAgentDelegate(),
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/a.c', symbol: 'a' }]),
      targetIndexOptions: {
        serverFactory: () => ({
          url: 'http://127.0.0.1:41235/mcp',
          async start() {
            replayServerStarts += 1;
          },
          async stop() {},
        }),
      },
    });
    const replayRes = await rtReplay.run({ until: 'unit:u1' });
    expect(replayRes.status).toBe('completed');
    expect(replayServerStarts).toBe(0);
  });

  it('aborts parked speculative-lead waiters immediately instead of deadlocking when a unit gate fails', async () => {
    const root = await makeTempDir('stage3-lead-deadlock');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/u1.c'), 'int u1_fn(int x) { return x + 1; }\n');
    await writeFile(join(sourceDir, 'src/u2.c'), 'int u2_fn(int x) { return x + 2; }\n');
    await writeFile(join(sourceDir, 'src/u3.c'), 'int u3_fn(int x) { return x + 3; }\n');

    const spec = parseMigrationSpec({
      projectName: 'lead-deadlock-regression',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, skipContractsForTrivial: true, confinement: { enabled: false } },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
        maxTaskRetries: 0,
        maxUnitRetries: 0,
        maxSpeculativeLead: 1,
      },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/u1.c', symbol: 'u1_fn' },
      { path: 'src/u2.c', symbol: 'u2_fn' },
      // u3 calls u1_fn so u3-t01 becomes DAG-ready ONLY after u1-t01 integrates
      // (filling maxSpeculativeLead=1), guaranteeing u3-t01 parks in acquireSpeculativeSlot!
      { path: 'src/u3.c', symbol: 'u3_fn', calls: ['u1_fn'] },
    ]);

    let u1IntegratedResolve!: () => void;
    const u1Integrated = new Promise<void>((r) => {
      u1IntegratedResolve = r;
    });
    let u3ImplInvoked = false;

    const rt = new AamfV2Runtime(spec, {
      runId: 'run-lead-deadlock',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'three units',
              outputFiles: [],
              units: [
                { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/u1.c'], dependsOn: [] },
                { id: 'u2', name: 'U2', targetPath: 'crates/u2', sourceFiles: ['src/u2.c'], dependsOn: [] },
                { id: 'u3', name: 'U3', targetPath: 'crates/u3', sourceFiles: ['src/u3.c'], dependsOn: ['u1'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'contract-designer') {
          const uid = req.unitId!;
          const rel = `crates/${uid}/src/${uid}.rs`;
          await writeTargetFile(req.cwd, rel, `pub fn ${uid}_fn(x: i32) -> i32 { todo!() }\n`);
          return {
            json: {
              status: 'completed',
              unitId: uid,
              summary: `skeleton ${uid}`,
              outputFiles: [rel],
              skeletonFiles: [rel],
              taskTargetMappings: [{ taskId: `${uid}-t01`, ownedPaths: [rel] }],
              placeholders: [{ filePath: rel, symbol: `${uid}_fn`, description: 'impl', ownerTaskId: `${uid}-t01` }],
            },
          };
        }
        if (req.role === 'implementer') {
          const uid = req.unitId!;
          if (uid === 'u2') {
            await u1Integrated;
          }
          if (uid === 'u3') {
            u3ImplInvoked = true;
          }
          const rel = `crates/${uid}/src/${uid}.rs`;
          await writeTargetFile(
            req.cwd,
            rel,
            `pub fn ${uid}_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(${uid}_fn(1), 2); }\n`,
          );
          return {
            json: {
              status: 'completed',
              taskId: req.taskId!,
              summary: `impl ${uid}`,
              outputFiles: [rel],
              implementedFiles: [rel],
              testFiles: [rel],
              dischargedPlaceholders: [`${uid}_fn`],
            },
          };
        }
        if (req.role === 'auditor') {
          if (req.unitId === 'u1' && !req.taskId) {
            u1IntegratedResolve();
            // Let u3 park in acquireSpeculativeSlot before unit-gate:u1 fails
            await new Promise((r) => setTimeout(r, 40));
            return {
              json: {
                status: 'completed',
                summary: 'u1 unit audit failed',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/u1/src/u1.rs'], checkedSymbols: ['u1_fn'] },
                findings: [{ id: 'parity:crates/u1/src/u1.rs:u1_fn', severity: 'critical', category: 'parity', message: 'fatal u1 defect' }],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: [`crates/${req.unitId}/src/${req.unitId}.rs`], checkedSymbols: [`${req.unitId}_fn`] },
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    // Must terminate cleanly with unit-gate failure rather than deadlocking on parked u3 waiter
    await expect(rt.run({ until: 'verified' })).rejects.toThrow(/Unit gate "u1" failed|Stage 3 Ready-DAG flow/);
    expect(u3ImplInvoked).toBe(false);
  }, 15_000);

  it('materializes declared source assets, scopes unit-audit to unit path, skips resolver on audit-error, and preserves compiling partial resolver fixes', async () => {
    const root = await makeTempDir('unit-gate-assets-and-partial');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await mkdir(join(sourceDir, 'test'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');
    await writeFile(join(sourceDir, 'LICENSE.md'), 'Public domain dedication.\n');
    await writeFile(join(sourceDir, 'test/fixture.txt'), 'fixture data\n');

    const spec = parseMigrationSpec({
      projectName: 'unit-gate-assets-partial',
      source: {
        path: sourceDir,
        language: 'c',
        assets: [
          { path: 'LICENSE.md', kind: 'asset', targetPath: 'LICENSE.md' },
          { path: 'test/fixture.txt', kind: 'fixture' },
        ],
      },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, skipContractsForTrivial: true, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxUnitRetries: 3 },
    });

    let unitAuditCalls = 0;
    let resolverCalls = 0;
    let sawUnitScopePrompt = false;
    let sawLicenseInWorktree = false;
    let sawFixtureInWorktree = false;
    let sawPartialFixOnNextAudit = false;

    const rt = new AamfV2Runtime(spec, {
      runId: 'run-assets-partial',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'single unit',
              outputFiles: [],
              units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          const outRel = 'crates/core/src/core.rs';
          await writeTargetFile(req.cwd, outRel, 'pub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(core_fn(1), 2); }\n');
          return {
            json: {
              status: 'completed',
              taskId: req.taskId ?? 'core-t01',
              summary: 'impl',
              outputFiles: [outRel],
              implementedFiles: [outRel],
              testFiles: [outRel],
              dischargedPlaceholders: [],
            },
          };
        }
        if (req.role === 'auditor' && !req.taskId) {
          unitAuditCalls += 1;
          if (unitAuditCalls === 1) {
            sawUnitScopePrompt =
              req.prompt.includes('Scope strictly to files inside `crates/core`')
              && req.prompt.includes('workspace-root non-code assets');
            sawLicenseInWorktree = await readFile(join(req.cwd, 'LICENSE.md'), 'utf-8')
              .then((c) => c.includes('Public domain dedication'))
              .catch(() => false);
            sawFixtureInWorktree = await readFile(join(req.cwd, 'test/fixture.txt'), 'utf-8')
              .then(() => true)
              .catch(() => false);
            // Attempt 1: simulate provider refusal / non-code audit-error -> resolver MUST be skipped!
            return { fail: 'Provider flagged request (transient audit-error)' };
          }
          if (unitAuditCalls === 2) {
            // Confirm attempt 1 did NOT invoke resolver or poison prior findings with audit-error
            expect(resolverCalls).toBe(0);
            expect(req.prompt).not.toContain('Prior Unit Gate Audit Findings');
            return {
              json: {
                status: 'completed',
                summary: 'found parity bug',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [
                  {
                    id: 'parity:crates/core/src/core.rs:core_fn',
                    severity: 'critical',
                    category: 'parity',
                    message: 'missing edge case',
                    filePath: 'crates/core/src/core.rs',
                    line: 1,
                  },
                ],
              },
            };
          }
          // Attempt 3: must observe the partial resolver's compiling in-unit fix on disk!
          const content = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8');
          sawPartialFixOnNextAudit = content.includes('PARTIAL_RESOLVER_FIX');
          return {
            json: {
              status: 'completed',
              summary: 'all findings resolved',
              outputFiles: [],
              passed: sawPartialFixOnNextAudit,
              coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
              findings: [],
            },
          };
        }
        if (req.role === 'resolver') {
          resolverCalls += 1;
          await writeTargetFile(
            req.cwd,
            'crates/core/src/core.rs',
            '// PARTIAL_RESOLVER_FIX\npub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(core_fn(1), 2); }\n',
          );
          // Report status="failed" due to an out-of-scope blocker while resolving the code finding!
          return {
            json: {
              status: 'failed',
              summary: 'Fixed core_fn parity bug; left out-of-scope finding unresolved',
              outputFiles: ['crates/core/src/core.rs'],
              resolvedFindingIds: ['parity:crates/core/src/core.rs:core_fn'],
              unresolvedFindingIds: ['policy:LICENSE.md:out-of-scope'],
              modifiedFiles: ['crates/core/src/core.rs'],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('completed');
    expect(sawUnitScopePrompt).toBe(true);
    expect(sawLicenseInWorktree).toBe(true);
    expect(sawFixtureInWorktree).toBe(false);
    expect(unitAuditCalls).toBe(3);
    expect(resolverCalls).toBe(1);
    expect(sawPartialFixOnNextAudit).toBe(true);
  });
});
