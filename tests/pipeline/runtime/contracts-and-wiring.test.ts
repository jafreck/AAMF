import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { resolveTargetLanguagePack } from '../../../src/languages/registry.js';
import { Logger } from '../../../src/logging/logger.js';
import { type CompilationUnitSpec } from '../../../src/spec/index.js';
import {
  applyDeclarativeWiring,
  auditorOutputToGateResult,
  buildUnitWiringDepConstraints,
  parseStopBoundary,
  resolveUnitPackageName,
} from '../../../src/pipeline/index.js';
import { externalDepsGuardGate } from '../../../src/verification/index.js';
import { createTestResources, writeWorkspaceFile as writeTargetFile } from '../../helpers/test-resources.js';

const resources = createTestResources();
const makeTempDir = (label: string) => resources.directory('memory', `runtime-contract-${label}`);
afterAll(() => resources.cleanup());

describe('Runtime boundaries and declarative wiring', () => {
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
      status: 'completed',
      outputFiles: [],
      summary: 'Found issue',
      coverage: { checkedFiles: ['src/a.rs'], checkedSymbols: ['fn_a'] },
      findings: [{ id: 'f1', severity: 'major', category: 'parity', message: 'mismatch' }],
    });
    expect(res.passed).toBe(false);
    expect(res.evidence?.['status']).toBe('failed');
    expect(res.evidence?.['checkedFiles']).toEqual(['src/a.rs']);
  });
});
