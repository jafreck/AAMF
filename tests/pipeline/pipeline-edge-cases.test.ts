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
import { resolveTargetLanguagePack } from '../../src/languages/registry.js';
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
  files: readonly { readonly path: string; readonly symbol: string }[],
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
        for (const f of files) {
          const fid = Number(insFile.run(f.path, spec.source.branch, spec.source.language).lastInsertRowid);
          insSym.run(fid, f.symbol, `int ${f.symbol}(int x)`);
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
          return {
            json: {
              status: 'completed',
              unitId: 'engine',
              summary: 'Compiled SCC seams',
              outputFiles: ['crates/engine/src/scc_a.rs', 'crates/engine/src/scc_b.rs'],
              skeletonFiles: ['crates/engine/src/scc_a.rs', 'crates/engine/src/scc_b.rs'],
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
});
