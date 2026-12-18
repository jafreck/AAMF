import { projectRunState } from '../../../src/observability/run-state-projector.js';
/**
 * Targeted unit & edge-case tests for AAMF v2 pipeline modules:
 *   - `src/pipeline/runtime/contracts.ts` (`parseStopBoundary`, `resolveUnitPackageName`,
 *     `applyDeclarativeWiring`, `auditorOutputToGateResult`)
 *   - `src/pipeline/stage1.ts`, `stage2.ts`, `stage3.ts`, `stage4.ts`, `runtime.ts`
 *     error/exhaustion paths, `dryRun`, `adopt()` (patch file, inline diff,
 *     invalid input, gate failure), `retry()` (invalid target, unit retry,
 *     preimage conflict -> `requires-rewind`), and cross-platform unverified
 *     build-profile obligation handling.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { cargoTestReport } from '../../helpers/test-reports.js';
import { replayDependencyGraphCommand, replayWorkspaceDependencyGraph } from '../../helpers/dependency-graphs.js';
import { replaySourcePolicy, replaySourcePolicyCommand } from '../../helpers/source-policy.js';
import { buildCodebaseSummary, openDb } from '@jafreck/lore';
import {
  buildInitialObligations,
  extractSourceGraphSnapshot,
  type SourceIndexResult,
  type SourceIndexService,
} from '../../../src/analysis/index.js';
import type {
  AgentBackendAdapter,
  BackendCommandRequest,
  BackendCommandSpec,
  BackendParsedOutput,
} from '../../../src/agents/index.js';
import { resolveTargetLanguagePack } from '../../../src/languages/registry.js';
import { Logger } from '../../../src/logging/logger.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type CompilationUnitSpec,
  type MigrationSpec,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../../src/spec/index.js';
import {
  AamfRuntime,
  applyDeclarativeWiring,
  auditorOutputToGateResult,
  buildUnitWiringDepConstraints,
  parseStopBoundary,
  resolveUnitPackageName,
} from '../../../src/pipeline/index.js';
import { externalDepsGuardGate } from '../../../src/verification/index.js';
import { GitWorkspaceRepo, RunLedger, SandboxService } from '../../../src/workspace/index.js';
import { createKeyedFakeWorkspace } from '../../helpers/fake-git-workspace.js';

import { isMemoryPath, newMemoryWorkspaceRoot } from '../../helpers/memory-workspace-fs.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'pipeline', 'edge-cases');
const MEMORY_ROOT = newMemoryWorkspaceRoot();
const createdDirs: string[] = [];
const fakeWs = createKeyedFakeWorkspace();

async function makeTempDir(label: string, scratchRoot = MEMORY_ROOT): Promise<string> {
  const dir = join(scratchRoot, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

async function writeTargetFile(cwd: string, relPath: string, content: string): Promise<void> {
  const full = join(cwd, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf-8');
}

afterAll(async () => {
  fakeWs.clear();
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
      const wdb = openDb(isMemoryPath(dbPath) ? ':memory:' : dbPath);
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
        const summary = buildCodebaseSummary(wdb, { branch: spec.source.branch });
        const graph = extractSourceGraphSnapshot(wdb, { branch: spec.source.branch, rootDir: sourceRoot });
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
      } finally {
        wdb.close();
      }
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
      const sourcePolicy = replaySourcePolicy(req);
      if (sourcePolicy) return sourcePolicy;
      if (req.command.includes('mock-test') || /\bcargo\s+test\b/.test(req.command)) {
        return {
          exitCode: 0,
          stdout: cargoTestReport(2),
          stderr: '',
          durationMs: 1,
          timedOut: false,
        };
      }
      return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false };
    },
  };
}

// ─── Unit Tests for pipeline contracts & stage2.ts helpers ────────────────────

describe('pipeline contracts & stage2 pure helpers', () => {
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

    // 3. Python pack (built-in Python barrel merger)
    const pyPack = resolveTargetLanguagePack('python');
    await applyDeclarativeWiring(
      dir,
      { modules: ['utils'], exports: ['from .utils import helper'] },
      emptyDelta,
      pyPack,
      'py_pkg',
    );
    const pyInit = await readFile(join(dir, 'py_pkg', pyPack.unitRootBarrels[0]!), 'utf-8');
    expect(pyInit).toContain('from . import utils');
    expect(pyInit).not.toContain('// module:');
    expect(pyInit).toContain('from .utils import helper');
  });

  it('safely wires Rust TOML inline tables, strips outer quotes, scopes duplicate/header matching, and enforces manifestDeps injection & DAG guards', async () => {
    const dir = await makeTempDir('wiring-safe-manifest');
    const emptyDelta = { added: [], modified: [], deleted: [] };
    const rustPack = resolveTargetLanguagePack('rust');
    const tsPack = resolveTargetLanguagePack('typescript');
    const warnings: string[] = [];
    const logger = new Logger({ logDir: join(dir, 'logs'), level: 'debug', console: false });
    vi.spyOn(logger, 'warn').mockImplementation((msg: string) => {
      warnings.push(msg);
    });

    // Cargo.toml with leading comment containing `# [dependencies]`, existing `[dev-dependencies]`,
    // dotted key, and `[dependencies.existing_sub]` subtable
    await writeTargetFile(
      dir,
      'crates/unit-b/Cargo.toml',
      [
        '# Note: do not edit # [dependencies] comment',
        '[package]',
        'name = "unit-b"',
        'version = "0.1.0"',
        '',
        '[dev-dependencies]',
        'serde = "1.0"',
        '',
        '[dependencies]',
        'already_dotted.workspace = true',
        '',
        '[dependencies.existing_sub]',
        'path = "../sqlite-vfs"',
        '',
      ].join('\n'),
    );

    const rustOptions = {
      allowedLocalDepPaths: ['crates/sqlite-vfs'],
      disallowedWorkspaceDepNames: ['unit-b', 'unit-c', 'unit_c_pkg'],
    };

    await applyDeclarativeWiring(
      dir,
      {
        manifestDeps: {
          'sqlite-vfs': '{ path = "../sqlite-vfs" }',
          'sqlite-vfs-lit': "{ path = '..\\\\sqlite-vfs' }",
          'sqlite-vfs-ver': '{ path = "../sqlite-vfs", version = "0.1.0" }',
          'ws-helper': '{ workspace = true }',
          serde: '{ version = "1.0", features = ["derive", ], default-features = false }',
          'empty-feat': '{ version = "1.0", features = [] }',
          thiserror: '"1.0"',
          anyhow: "'2.0'",
          already_dotted: '{ workspace = true }',
          existing_sub: '{ path = "../sqlite-vfs" }',
          // Unsafe / disallowed entries that must be warned & skipped:
          'bad dep': '1.0',
          'newline-evil': '1.0"\n[build-dependencies]\nevil = "0.1',
          'ctrl-evil': '1.0\0',
          'malformed-trailing': '{ path = "../sqlite-vfs" } # comment',
          'malformed-unclosed': '{ path = "../sqlite-vfs"',
          'malformed-array': '{ features = ["a", ',
          'malformed-empty': '{}',
          'malformed-num': '{ version = 123 }',
          'malformed-dup': '{ path = "../sqlite-vfs", path = "../sqlite-vfs" }',
          'malformed-table-comma': '{ path = "../sqlite-vfs", }',
          'malformed-surrogate': '{ version = "1.0\\uD800" }',
          'smuggled-nul-path': '{ path = "../sqlite-vfs\\u0000" }',
          'bad-pkg-alias': '{ package = "bad pkg", version = "1.0" }',
          'escape-dep': '{ path = "../../../../etc" }',
          'escape-win-dep': "{ path = '..\\\\..\\\\..\\\\..\\\\etc' }",
          'abs-dep': '{ path = "/etc/passwd" }',
          'self-dep': '{ path = "." }',
          'downstream-path': '{ path = "../unit-c" }',
          'unit-c': '{ workspace = true }',
          'unit_b': '{ version = "0.1.0" }',
          'unit_c_pkg': '0.1.0',
          'alias-downstream': '{ package = "unit-c-pkg", version = "0.1" }',
        },
      },
      emptyDelta,
      rustPack,
      'crates/unit-b',
      logger,
      rustOptions,
    );

    // Re-running valid entries is completely idempotent
    await applyDeclarativeWiring(
      dir,
      {
        manifestDeps: {
          'sqlite-vfs': '{ path = "../sqlite-vfs" }',
          'ws-helper': '{ workspace = true }',
          serde: '{ version = "1.0", features = ["derive"], default-features = false }',
          thiserror: '"1.0"',
        },
      },
      emptyDelta,
      rustPack,
      'crates/unit-b',
      logger,
      rustOptions,
    );

    const cargo = await readFile(join(dir, 'crates/unit-b/Cargo.toml'), 'utf-8');
    // Comment line untouched; additions inserted under real `[dependencies]` header
    expect(cargo).toContain('# Note: do not edit # [dependencies] comment\n[package]');
    expect(cargo).toContain('sqlite-vfs = { path = "../sqlite-vfs" }');
    expect(cargo).toContain("sqlite-vfs-lit = { path = '..\\\\sqlite-vfs' }");
    expect(cargo).toContain('sqlite-vfs-ver = { path = "../sqlite-vfs", version = "0.1.0" }');
    expect(cargo).toContain('ws-helper = { workspace = true }');
    // [dev-dependencies] `serde` did NOT block adding `serde` under [dependencies]
    expect(cargo).toContain('serde = { version = "1.0", features = ["derive", ], default-features = false }');
    expect(cargo).toContain('empty-feat = { version = "1.0", features = [] }');
    expect(cargo).toContain('thiserror = "1.0"');
    expect(cargo).toContain('anyhow = "2.0"');
    // Idempotency & dotted/subtable deduplication
    expect(cargo.match(/^sqlite-vfs\s*=/gm)?.length).toBe(1);
    expect(cargo.match(/^already_dotted\b/gm)?.length).toBe(1);
    expect(cargo.match(/^existing_sub\s*=/gm)).toBeNull();
    // Unsafe / disallowed entries were NOT written
    for (const rejected of [
      'bad dep',
      'newline-evil',
      'ctrl-evil',
      'malformed-trailing',
      'malformed-unclosed',
      'malformed-array',
      'malformed-empty',
      'malformed-num',
      'malformed-dup',
      'malformed-table-comma',
      'malformed-surrogate',
      'smuggled-nul-path',
      'bad-pkg-alias',
      'escape-dep',
      'escape-win-dep',
      'abs-dep',
      'self-dep',
      'downstream-path',
      'unit-c',
      'unit_b',
      'unit_c_pkg',
      'alias-downstream',
    ]) {
      expect(cargo).not.toContain(rejected);
    }
    expect(warnings.length).toBeGreaterThanOrEqual(15);

    // Feed resulting Cargo.toml to externalDepsGuardGate: path/workspace allowed, external versions blocked
    const guardRes = await externalDepsGuardGate.run({
      treeOid: 'c'.repeat(40),
      manifests: [{ path: 'crates/unit-b/Cargo.toml', content: cargo }],
      allowExternalDependencies: false,
    });
    expect(guardRes.passed).toBe(false);
    const blockedNames = guardRes.findings.map((f) => f.id).sort();
    expect(blockedNames).toEqual([
      'external-dep:crates/unit-b/Cargo.toml:anyhow',
      'external-dep:crates/unit-b/Cargo.toml:empty-feat',
      'external-dep:crates/unit-b/Cargo.toml:serde',
      'external-dep:crates/unit-b/Cargo.toml:thiserror',
    ]);

    // CRLF Cargo.toml must NOT append a duplicate [dependencies] header
    await writeTargetFile(
      dir,
      'crates/unit-crlf/Cargo.toml',
      '[package]\r\nname = "unit-crlf"\r\n\r\n[dependencies]\r\nexisting = "1.0"\r\n',
    );
    await applyDeclarativeWiring(
      dir,
      { manifestDeps: { 'sqlite-vfs': '{ path = "../sqlite-vfs" }' } },
      emptyDelta,
      rustPack,
      'crates/unit-crlf',
      logger,
      rustOptions,
    );
    const crlfCargo = await readFile(join(dir, 'crates/unit-crlf/Cargo.toml'), 'utf-8');
    expect(crlfCargo.match(/\[dependencies\]/g)?.length).toBe(1);
    expect(crlfCargo).toContain('sqlite-vfs = { path = "../sqlite-vfs" }');

    // TS/JS package.json guards: prototype keys, control chars, local path escape/DAG, workspace DAG
    await writeTargetFile(dir, 'packages/pkg-b/package.json', JSON.stringify({ name: 'pkg-b' }, null, 2));
    const tsDeps: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
      '@ws/upstream': 'file:../pkg-a',
      '@ws/upstream-ws-path': 'workspace:../pkg-a',
      '@ws/downstream-file': 'file:../pkg-c',
      '@ws/downstream-ws-path': 'workspace:../pkg-c',
      '@ws/escape': 'file:../../../../etc',
      '@ws/self': 'file:.',
      'pkg-c': 'workspace:*',
      'newline-key\n': '^1.0.0',
      'newline-val': '^1.0.0\n',
      constructor: '^1.0.0',
      prototype: '^1.0.0',
    });
    Object.defineProperty(tsDeps, '__proto__', { value: '^1.0.0', enumerable: true });

    await applyDeclarativeWiring(
      dir,
      { manifestDeps: tsDeps },
      emptyDelta,
      tsPack,
      'packages/pkg-b',
      logger,
      {
        allowedLocalDepPaths: ['packages/pkg-a'],
        disallowedWorkspaceDepNames: ['pkg-b', 'pkg-c'],
      },
    );

    const pkgJson = JSON.parse(await readFile(join(dir, 'packages/pkg-b/package.json'), 'utf-8')) as {
      dependencies: Record<string, string>;
    };
    expect(pkgJson.dependencies).toEqual({
      '@ws/upstream': 'file:../pkg-a',
      '@ws/upstream-ws-path': 'workspace:../pkg-a',
    });

    // Unit DAG helper: transitive upstream paths allowed, self/sibling/downstream disallowed
    const planUnits: CompilationUnitSpec[] = [
      { id: 'u0', name: 'U0', packageName: 'pkg-u0', targetPath: 'crates/u0', sourceFiles: ['a.c'], dependsOn: [], isPublicBoundary: false },
      { id: 'u1', name: 'U1', packageName: 'pkg-u1', targetPath: 'crates/u1', sourceFiles: ['b.c'], dependsOn: ['u0'], isPublicBoundary: false },
      { id: 'u2', name: 'U2', packageName: 'pkg-u2', targetPath: 'crates/u2', sourceFiles: ['c.c'], dependsOn: ['u1'], isPublicBoundary: false },
      { id: 'u-sib', name: 'USib', packageName: 'pkg-sib', targetPath: 'crates/sib', sourceFiles: ['d.c'], dependsOn: ['u0'], isPublicBoundary: false },
    ];
    const constraints = buildUnitWiringDepConstraints(
      {
        planHash: 'h',
        units: planUnits,
        tasks: [],
        effectiveParallelWidth: 1,
        serializationRatio: 1,
        createdAt: new Date().toISOString(),
      },
      planUnits[2]!,
    );
    expect([...constraints.allowedLocalDepPaths!].sort()).toEqual(['crates/u0', 'crates/u1']);
    expect(constraints.disallowedWorkspaceDepNames).toContain('u2');
    expect(constraints.disallowedWorkspaceDepNames).toContain('pkg-u2');
    expect(constraints.disallowedWorkspaceDepNames).toContain('u-sib');
    expect(constraints.disallowedWorkspaceDepNames).toContain('pkg-sib');
    expect(constraints.disallowedWorkspaceDepNames).not.toContain('u0');
    expect(constraints.disallowedWorkspaceDepNames).not.toContain('u1');
  });

  it('converts AuditorOutput to GateResult accurately', () => {
    const res = auditorOutputToGateResult('unit-audit:u1', 2, 'a'.repeat(40), 15, {
      passed: false,
      summary: 'Found issue',
      coverage: { checkedFiles: ['src/a.rs'], checkedSymbols: ['fn_a'] },
      findings: [{ id: 'f1', severity: 'major', category: 'parity', message: 'mismatch' }],
    });
    expect(res.passed).toBe(false);
    expect(res.evidence?.['status']).toBe('failed');
    expect(res.evidence?.['checkedFiles']).toEqual(['src/a.rs']);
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
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const rtDry = new AamfRuntime(spec, { runId: 'run-dry' });
    await expect(rtDry.inspect('overview')).rejects.toThrow(/No AAMF run ledger/);
    const dryRes = await rtDry.run({ dryRun: true });
    expect(dryRes.status).toBe('dry-run');
    expect(dryRes.preflight).toBeDefined();

    // Stage 1: architect fails every repair round -> throws
    const rtArchFail = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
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
      pipeline: { stateDir: stateDir2, confinement: { enabled: false } },
    });
    const rtS2Fail = new AamfRuntime(spec2, {
      ...fakeWs.runtimeOptions,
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
    await expect(rtS2Fail.run()).rejects.toThrow(/Stage 2 scaffold build verification failed/);
  });

  it('exercises cross-platform unverified build-profile obligation, adopt() via inline diff & patch file & failure rejection, and retry() invalid target + unit retry', async () => {
    const root = await makeTempDir('stage4-adopt-retry', SCRATCH_ROOT);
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
        commands: {
          build: 'mock-build', lint: 'mock-lint', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test',
          dependencyGraph: replayDependencyGraphCommand,
        },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
      policy: { allowExternalDependencies: false, sourcePolicyCommand: replaySourcePolicyCommand },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] },
    ];

    const offlineCommands: string[] = [];
    let reportStub = false;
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
    }, async (req) => {
      if (req.profile === 'offline-verify') offlineCommands.push(req.command);
      const sourcePolicy = replaySourcePolicy(req, (_, check) =>
        reportStub && check.rule === 'stub' && check.paths.includes('crates/u1/src/a.rs')
          ? [{ id: 'broken-stub', path: 'crates/u1/src/a.rs', line: 1, message: 'Analyzer found a broken stub' }]
          : []);
      if (sourcePolicy) return sourcePolicy;
      return replayWorkspaceDependencyGraph(req, units.map(unit => unit.targetPath));
    });

    const rt = new AamfRuntime(spec, {
      runId: 'run-edge-s4',
      sandbox,
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/a.c', symbol: 'a' }]),
    });

    // Foreign build-profile obligation is marked unverified -> assuranceLevel is 'unverified'
    const res = await rt.run();
    expect(res.status).toBe('completed');
    expect(res.stage5?.assuranceLevel).toBe('unverified');
    expect(res.stage5?.report.obligations.unverifiedBuildProfiles.map((o) => o.subject)).toEqual([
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
    expect(adoptRes1.gateResults.find(result => result.gateName === 'source-policy')).toMatchObject({
      passed: true, treeOid: adoptRes1.treeOid,
      evidence: { sourcePolicyScope: 'workspace', request: { treeOid: adoptRes1.treeOid }, report: { analyzer: 'synthetic-source-policy-fixture' } },
    });
    expect(adoptRes1.gateResults.find(result => result.gateName === 'resolved-dependencies')).toMatchObject({
      passed: true, treeOid: adoptRes1.treeOid, evidence: { dependencyGraphStatus: 'verified', packageCount: 2 },
    });

    const git = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-edge-s4' });
    const tip = await git.getTipCommit();
    const tipTree = await git.getCommitTree(tip);
    const manifestEntry = (await git.readTreeEntries(tipTree)).get('crates/u1/Cargo.toml')!;
    expect(manifestEntry).toBeDefined();
    const manifest = await git.readBlob(manifestEntry.oid);
    const manifestLines = manifest.split('\n');
    const trailingNewline = manifest.endsWith('\n');
    if (trailingNewline) manifestLines.pop();
    const lastLine = manifestLines.pop()!;
    const externalPatch = [
      'diff --git a/crates/u1/Cargo.toml b/crates/u1/Cargo.toml',
      '--- a/crates/u1/Cargo.toml',
      '+++ b/crates/u1/Cargo.toml',
      `@@ -1,${manifestLines.length + 1} +1,${manifestLines.length + 2} @@`,
      ...manifestLines.map((line) => ` ${line}`),
      `-${lastLine}`,
      ...(!trailingNewline ? ['\\ No newline at end of file'] : []),
      `+${lastLine}`,
      '+external = "1"',
      '',
    ].join('\n');
    offlineCommands.length = 0;
    await expect(rt.adopt(externalPatch)).rejects.toThrow(/external-deps-guard|External non-workspace dependency/);
    expect(offlineCommands).toEqual([]);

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
    reportStub = true;
    await expect(rt.adopt(badPatchPath)).rejects.toThrow(/Adopt rejected.*Analyzer found a broken stub/);
    reportStub = false;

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
        maxLinesPerTask: 250,
        coalesceSmallTasks: false,
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
    });

    const sourceIndexService: Pick<SourceIndexService, 'index'> = {
      async index(s: MigrationSpec): Promise<SourceIndexResult> {
        const dbPath = join(s.pipeline.stateDir, 'kb.db');
        await mkdir(dirname(dbPath), { recursive: true });
        const wdb = openDb(isMemoryPath(dbPath) ? ':memory:' : dbPath);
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
          const summary = buildCodebaseSummary(wdb, { branch: s.source.branch });
          const graph = extractSourceGraphSnapshot(wdb, { branch: s.source.branch, rootDir: sourceDir });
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
        } finally {
          wdb.close();
        }
      },
    };

    const capturedPrompts: { role: AgentRole; prompt: string; taskId?: string }[] = [];
    const authoredPaths = new Map<string, string>();
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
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
        if (req.role === 'implementer') {
          const targetSectionIdx = req.prompt.lastIndexOf('Owned Target Paths');
          const searchSlice = targetSectionIdx >= 0 ? req.prompt.slice(targetSectionIdx) : req.prompt;
          const targetMatch = searchSlice.match(/crates\/engine\/src\/[a-z0-9_]+\.rs/);
          const outFile = targetMatch?.[0] ?? 'crates/engine/src/scc_a.rs';
          await writeTargetFile(req.cwd, outFile, 'pub fn impl_fn() -> i32 { 1 }\n#[test] fn t() { assert_eq!(impl_fn(), 1); }\n');
          if (req.taskId) authoredPaths.set(req.taskId, outFile);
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
          const targetPath = req.taskId ? authoredPaths.get(req.taskId) : undefined;
          const obligations = targetPath
            ? [...req.prompt.matchAll(/^- "(intra-cycle-stub:[^"]+)":/gm)].map((match) => ({
              obligationId: match[1]!, targetPath,
            }))
            : [];
          return {
            json: {
              status: 'completed',
              summary: 'Passed audit',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: [targetPath ?? 'crates/engine/src/scc_a.rs'], checkedSymbols: ['scc_a_fn'] },
              placeholderWitnesses: obligations,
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
    expect(res.status).toBe('stopped');

    // Stage 1 saw giant symbol & forwarded submoduleSplits
    const archPrompt = capturedPrompts.find((p) => p.role === 'architect')!.prompt;
    expect(archPrompt).toContain('Giant Monolithic Symbols (Consider submoduleSplits)');
    expect(archPrompt).toContain('mega_exec');
    expect(archPrompt).toContain('cyclomatic=95');
    expect(res.stage1?.proposal.submoduleSplits?.['src/mega.c']).toHaveLength(2);

    // Stage 3 injected Deferred Intra-Unit Cycle Seams into at least one implementer prompt
    const implPrompts = capturedPrompts.filter((p) => p.role === 'implementer');
    expect(implPrompts.some((p) => p.prompt.includes('Deferred Intra-Unit Cycle Seams'))).toBe(true);

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const observed = ledger.listGateResults().flatMap(gate =>
        gate.passed && Array.isArray(gate.evidence?.['placeholderWitnesses']) ? gate.evidence['placeholderWitnesses'] as unknown[] : [],
      );
      const placeholders = ledger.listObligations({ unitId: 'engine' }).filter(obligation => obligation.kind === 'skeleton-placeholder');
      expect(placeholders.length).toBeGreaterThan(0);
      for (const placeholder of placeholders) {
        expect(placeholder.status).toBe('discharged');
        expect(observed).toContainEqual(expect.objectContaining({ obligationId: placeholder.id }));
      }
    } finally {
      ledger.close();
    }

    expect((await projectRunState(stateDir))?.units).toEqual(expect.arrayContaining([expect.objectContaining({ unitId: 'engine' })]));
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
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { maxTaskRetries: 0, auditMode: 'risk-gated', sampleRate: 0 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/core.c', symbol: 'core_calc' },
    ]);

    // Run 1: fail test on attempt 1 (maxTaskRetries: 0 -> simulates crash/abort after attempt 1 fails)
    let failTest = true;
    let sawRunningSnapshot = false;
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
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
            const progress = (await projectRunState(stateDir))!;
            sawRunningSnapshot = progress.currentStage === 3
              && progress.tasks.some(task => task.status === 'unknown') && progress.pendingInvocations === 1 && progress.runStatus === 'unknown';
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
    expect((await projectRunState(stateDir))).toMatchObject({
      activeWorkers: 0, tasksRunning: 0, tasksFailed: 1,
    });

    // Verify failed attempt tree was pinned in Git and recorded in SQLite
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-att-resume', autoInit: false });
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
      expect(latest?.diagnostic).not.toHaveProperty('commandOutput');
      expect(await readFile(join(stateDir, latest!.diagnosticPath!), 'utf8')).toContain('left: 1000, right: 2');
    } finally {
      ledgerCheck.close();
    }
    expect(await gitRepo.getRef(gitRepo.attemptRef(persistedTaskId))).toBeDefined();

    // Run 2 (resume): verify owned file from persisted tree is materialized before the implementer writes,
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
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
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
    expect(resumed.status).toBe('stopped');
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
      pipeline: { stateDir, maxLinesPerTask: 300, confinement: { enabled: false } },
      verification: { maxTaskRetries: 2, auditMode: 'every-task', sampleRate: 0 },
    });

    // Source index with cross-unit call edge heavy_fn -> base_fn and high complexity on heavy_fn so difficulty === 'high'
    const sourceIndexService: Pick<SourceIndexService, 'index'> = {
      async index(s: MigrationSpec): Promise<SourceIndexResult> {
        const dbPath = join(s.pipeline.stateDir, 'kb.db');
        await mkdir(dirname(dbPath), { recursive: true });
        const wdb = openDb(isMemoryPath(dbPath) ? ':memory:' : dbPath);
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
          const summary = buildCodebaseSummary(wdb, { branch: s.source.branch });
          const graph = extractSourceGraphSnapshot(wdb, { branch: s.source.branch, rootDir: sourceDir });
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
        } finally {
          wdb.close();
        }
      },
    };

    const recordedModels: Array<{ role: AgentRole; unitId?: string; attempt: number; model: string; effort?: string }> = [];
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

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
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
          if (req.role === 'implementer') {
            const uid = req.unitId ?? 'base';
            if (uid === 'heavy') {
              heavyImplCalls += 1;
              if (heavyImplCalls === 1) {
                const progress = (await projectRunState(spec.pipeline.stateDir))!;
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
    expect(res.status).toBe('stopped');
    expect(restoredProgressOnResume).toBe(true);

    // Stage 3 model routing for frontier-difficulty `heavy` task:
    // attempt 1 -> frontier-m (high), attempt 2 (localized test failure) -> balanced-m (max), attempt 3 -> frontier-m (max)
    const heavyImplModels = recordedModels.filter((m) => m.role === 'implementer' && m.unitId === 'heavy');
    expect(heavyImplModels.map((m) => [m.attempt, m.model, m.effort])).toEqual([
      [1, 'frontier-m', 'high'],
      [2, 'balanced-m', 'max'],
      [3, 'frontier-m', 'max'],
    ]);
  });

  it('applies Stage 3 cross-unit apiChangeRequest via per-unit ApiEvolutionCoordinator and rejects non-ancestor requests', async () => {
    const root = await makeTempDir('stage3-api-evolution');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');
    await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x) + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage3-api-evo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-workspace-build', test: 'mock-test', unitBuild: 'mock-unit-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 3 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/core.c', symbol: 'core_fn' },
      { path: 'src/app.c', symbol: 'app_fn' },
    ]);

    let appImplCalls = 0;
    let resolverCalls = 0;
    let appSawEvolvedCoreOnDisk = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-api-evo',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'two units',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
              ],
              patterns: '# Patterns',
              charter: '# Charter\n- Error codes in core.',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          if (req.unitId === 'core') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(core_fn(1), 2); }\n');
            return {
              json: {
                status: 'completed',
                taskId: req.taskId ?? 'core-t01',
                summary: 'implemented core',
                outputFiles: ['crates/core/src/core.rs'],
                implementedFiles: ['crates/core/src/core.rs'],
                testFiles: ['crates/core/src/core.rs'],
                dischargedPlaceholders: [],
              },
            };
          }
          appImplCalls += 1;
          if (appImplCalls === 1) {
            // Attempt 1 requests API evolution on non-ancestor/unknown unit -> rejected before calling resolver!
            return {
              json: {
                status: 'needs-review',
                taskId: req.taskId ?? 'app-t01',
                summary: 'Requested invalid target unit',
                outputFiles: [],
                implementedFiles: [],
                testFiles: [],
                dischargedPlaceholders: [],
                apiChangeRequest: {
                  targetUnit: 'nonexistent',
                  kind: 'additive',
                  reason: 'bad target',
                  proposedApi: 'pub fn nope()',
                },
              },
            };
          }
          if (appImplCalls === 2) {
            // Attempt 2 requests valid additive API evolution on upstream `core`
            return {
              json: {
                status: 'needs-review',
                taskId: req.taskId ?? 'app-t01',
                summary: 'Need weak_handle accessor on core',
                outputFiles: [],
                implementedFiles: [],
                testFiles: [],
                dischargedPlaceholders: [],
                apiChangeRequest: {
                  targetUnit: 'core',
                  kind: 'additive',
                  reason: 'App needs weak_handle helper from core',
                  proposedApi: 'pub fn weak_handle() -> usize',
                },
              },
            };
          }
          const coreContent = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8');
          appSawEvolvedCoreOnDisk = coreContent.includes('pub fn weak_handle() -> usize');
          await writeTargetFile(req.cwd, 'crates/app/src/app.rs', 'pub fn app_fn(x: i32) -> i32 { x + 2 }\n#[test] fn t() { assert_eq!(app_fn(1), 3); }\n');
          return {
            json: {
              status: 'completed',
              taskId: req.taskId ?? 'app-t01',
              summary: 'implemented app against evolved core@v2',
              outputFiles: ['crates/app/src/app.rs'],
              implementedFiles: ['crates/app/src/app.rs'],
              testFiles: ['crates/app/src/app.rs'],
              dischargedPlaceholders: [],
            },
          };
        }
        if (req.role === 'resolver') {
          resolverCalls += 1;
          await writeTargetFile(
            req.cwd,
            'crates/core/src/core.rs',
            'pub fn core_fn(x: i32) -> i32 { x + 1 }\npub fn weak_handle() -> usize { 1 }\n#[test] fn t() { assert_eq!(core_fn(1), 2); }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Evolved core with additive weak_handle',
              outputFiles: ['crates/core/src/core.rs'],
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/core/src/core.rs'],
            },
          };
        }
        if (req.role === 'auditor') {
          const uid = req.unitId ?? 'core';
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
      }),
    });

    const res = await rt.run({ until: 'unit:app' });
    expect(res.status).toBe('stopped');
    expect(appImplCalls).toBe(3);
    expect(resolverCalls).toBe(1);
    expect(appSawEvolvedCoreOnDisk).toBe(true);
    const coreCert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    const appCert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'app');
    expect(coreCert?.unitVersion).toBe(2);
    expect(appCert?.dependencyVersions['core']).toBe(coreCert?.commitOid);
  });

  it('bounds unit-gate audit to frozen queue F_0, drops unlinked nitpicks on re-audit, and certifies provisional when audit debt persists', async () => {
    const root = await makeTempDir('unit-gate-causal-provisional');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'unit-gate-causal',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1 },
    });

    let unitAuditCalls = 0;
    let sawFrozenQueuePrompt = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-ug-causal',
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
          if (req.taskId) return { json: { status: 'completed', summary: 'task audit passed', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: [] }, findings: [] } };
          unitAuditCalls += 1;
          if (unitAuditCalls === 1) {
            return {
              json: {
                status: 'completed',
                summary: 'found bug_a + out-of-unit license issue',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [
                  { id: 'parity:crates/core/src/core.rs:bug_a', severity: 'critical', category: 'parity', message: 'contested bug_a', filePath: 'crates/core/src/core.rs', repairPaths: ['crates/core/src/core.rs'], line: 1 },
                  { id: 'doc:LICENSE.md:missing', severity: 'major', category: 'doc', message: 'out-of-unit license note', filePath: 'LICENSE.md', repairPaths: ['LICENSE.md'] },
                ],
              },
            };
          }
          sawFrozenQueuePrompt = req.prompt.includes('Frozen Queue F_0') && req.prompt.includes('contested bug_a');
          return {
            json: {
              status: 'completed',
              summary: 'bug_a contested plus an unlinked nitpick',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
              findings: [
                { id: 'parity:crates/core/src/core.rs:bug_a', severity: 'critical', category: 'parity', message: 'contested bug_a', filePath: 'crates/core/src/core.rs', repairPaths: ['crates/core/src/core.rs'], line: 1 },
                { id: 'style:crates/core/src/core.rs:unlinked_nit', severity: 'minor', category: 'style', message: 'unlinked nitpick', filePath: 'crates/core/src/core.rs', repairPaths: ['crates/core/src/core.rs'], line: 1 },
              ],
            },
          };
        }
        if (req.role === 'resolver') {
          await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// resolver edit\npub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() { assert_eq!(core_fn(1), 2); }\n');
          return {
            json: {
              status: 'completed',
              summary: 'repaired',
              outputFiles: ['crates/core/src/core.rs'],
              resolvedFindingIds: [],
              unresolvedFindingIds: ['parity:crates/core/src/core.rs:bug_a'],
              modifiedFiles: ['crates/core/src/core.rs'],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');
    expect(unitAuditCalls).toBe(2);
    expect(sawFrozenQueuePrompt).toBe(true);
    const cert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    expect(cert?.status).toBe('provisional');
    // Unlinked nitpick was mechanically dropped; only frozen queue item bug_a remains in openAuditDebt!
    expect(cert?.openAuditDebt?.map((f) => f.id)).toEqual(['parity:crates/core/src/core.rs:bug_a']);
  });

  it('enables TargetIndexService by default for non-replay runtimes, registers loopback port on SandboxService, and degrades gracefully on start error', async () => {
    const root = await makeTempDir('target-index-default', SCRATCH_ROOT);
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

    const makeRuntimeSpec = (runtime: 'copilot' | 'replay', subStateDir: string, outputPath: string) =>
      parseMigrationSpec({
        projectName: 'tidx-default',
        policy: { sourcePolicyCommand: replaySourcePolicyCommand },
        source: { path: sourceDir, language: 'c' },
        target: { outputPath, language: 'rust', commands: {} },
        agents: { runtime, concurrency: 1 },
        pipeline: { stateDir: subStateDir, confinement: { enabled: false } },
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
    const rtCopilot = new AamfRuntime(makeRuntimeSpec('copilot', stateDir, targetDir), {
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
    expect(copilotRes.status).toBe('stopped');
    expect(serverStarts).toBeGreaterThanOrEqual(1);
    expect(serverStops).toBeGreaterThanOrEqual(1);
    expect(addPortSpy).toHaveBeenCalledWith(41234);
    expect(seenMcpTargetUrls).toContain('http://127.0.0.1:41234/mcp');

    // 2. When targetIndex.start() throws, Stage 3 logs a warning and still succeeds
    const stateDir2 = join(root, 'state-fail-start');
    const rtWarn = new AamfRuntime(makeRuntimeSpec('copilot', stateDir2, join(root, 'target-fail-start')), {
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
    expect(warnRes.status).toBe('stopped');

    // 3. Replay runtime keeps TargetIndexService disabled by default unless explicitly opted in
    let replayServerStarts = 0;
    const stateDir3 = join(root, 'state-replay-default');
    const rtReplay = new AamfRuntime(makeRuntimeSpec('replay', stateDir3, join(root, 'target-replay')), {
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
    expect(replayRes.status).toBe('stopped');
    expect(replayServerStarts).toBe(0);
  });

  it('fails cleanly without deadlocking or launching downstream units when an upstream unit gate fails', async () => {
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
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
        maxTaskRetries: 0,
        maxUnitRetries: 0,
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

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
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
                findings: [{ id: 'parity:crates/u1/src/u1.rs:u1_fn', severity: 'critical', category: 'parity', message: 'fatal u1 defect', filePath: 'crates/u1/src/u1.rs', repairPaths: ['crates/u1/src/u1.rs'] }],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/u1.rs'], checkedSymbols: ['u1_fn'] },
              verdicts: [{
                findingId: 'audit-debt:u1:parity:crates/u1/src/u1.rs:u1_fn',
                status: 'confirmed-fixed',
                evidence: 'Reviewed crates/u1/src/u1.rs::u1_fn',
              }],
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    // Provisional u1 lets u3 proceed; the individual verdict still needs behavioral verification.
    await expect(rt.run({ until: 'verified' })).rejects.toThrow(/Obligation Ledger not closed|open audit debt/);
    expect(u3ImplInvoked).toBe(true);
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
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxUnitRetries: 3 },
    });

    let unitAuditCalls = 0;
    let resolverCalls = 0;
    let sawUnitScopePrompt = false;
    let sawLicenseInWorktree = false;
    let sawFixtureInWorktree = false;
    let sawPartialFixOnNextAudit = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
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
        if (req.role === 'auditor') {
          if (req.taskId) return { json: { status: 'completed', summary: 'task audit passed', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: [] }, findings: [] } };
          unitAuditCalls += 1;
          if (unitAuditCalls === 1) {
            sawUnitScopePrompt =
              req.prompt.includes('Inspect ONLY files inside `crates/core`')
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
                    repairPaths: ['crates/core/src/core.rs'],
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
              ...(sawPartialFixOnNextAudit ? { verdicts: [{ findingId: 'parity:crates/core/src/core.rs:core_fn', status: 'confirmed-fixed', evidence: 'verified crates/core/src/core.rs' }] } : {}),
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
    expect(res.status).toBe('stopped');
    expect(sawUnitScopePrompt).toBe(true);
    expect(sawLicenseInWorktree).toBe(true);
    expect(sawFixtureInWorktree).toBe(false);
    expect(unitAuditCalls).toBe(3);
    expect(resolverCalls).toBe(1);
    expect(sawPartialFixOnNextAudit).toBe(true);
  });
});
