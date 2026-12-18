import { describe, expect, it } from 'vitest';
import { resolveLanguageMetadata } from '../../src/languages/metadata.js';
import {
  externalDepsGuardGate,
  ownedPathGuardGate,
  prohibitedDepsGate,
  deferUnverifiedSymbolCoverage,
  symbolCoverageGate,
} from '../../src/verification/static-gates.js';

const TREE_OID = 'a'.repeat(40);
const RUST_PACK = resolveLanguageMetadata('rust');
const TS_PACK = resolveLanguageMetadata('typescript');
const CSHARP_PACK = resolveLanguageMetadata('csharp');

describe('ownedPathGuardGate', () => {
  it('passes when all authored files are inside ownedPaths or declaredRepairPaths', async () => {
    const res = await ownedPathGuardGate.run({
      treeOid: TREE_OID,
      task: { id: 'task-1', ownedPaths: ['crates/core/src/parser.rs', 'crates/core/tests'] },
      authoredDelta: {
        added: ['crates/core/tests/parser_test.rs'],
        modified: ['crates/core/src/parser.rs', 'crates/core/src/helper.rs'],
        deleted: [],
      },
      declaredRepairPaths: ['crates/core/src/helper.rs'],
      languagePack: RUST_PACK,
    });

    expect(res.passed).toBe(true);
    expect(res.findings).toHaveLength(0);
    expect(res.tier).toBe(0);
  });

  it('rejects edits to protected manifests, shared unit root barrels, unowned paths, and path traversal', async () => {
    const res = await ownedPathGuardGate.run({
      treeOid: TREE_OID,
      task: { id: 'task-2', ownedPaths: ['crates/core/src/parser.rs'] },
      authoredDelta: {
        added: ['crates/core/Cargo.toml', '../escape.rs'],
        modified: ['crates/core/src/lib.rs', 'crates/core/src/other.rs'],
        deleted: [],
      },
      languagePack: RUST_PACK,
    });

    expect(res.passed).toBe(false);
    const categories = res.findings.map((f) => f.category);
    expect(categories).toContain('protected-manifest-edit');
    expect(categories).toContain('protected-barrel-edit');
    expect(categories).toContain('unowned-path-edit');
    expect(categories).toContain('unsafe-path');
  });

  it('blocks manifest extensions (e.g. .csproj)', async () => {
    const csharpRes = await ownedPathGuardGate.run({
      treeOid: TREE_OID,
      task: { id: 'task-cs', ownedPaths: ['src/Core'] },
      authoredDelta: {
        added: [],
        modified: ['src/Core/Core.csproj'],
        deleted: [],
      },
      languagePack: CSHARP_PACK,
    });
    expect(csharpRes.passed).toBe(false);
    expect(csharpRes.findings[0]?.category).toBe('protected-manifest-edit');

  });
});

describe('prohibitedDepsGate', () => {
  it('does not conflate JSON configuration values with dependency declarations', async () => {
    const result = await prohibitedDepsGate.run({
      treeOid: TREE_OID,
      prohibitedDependencies: ['legacy'],
      languagePack: TS_PACK,
      manifests: [
        { path: 'tsconfig.json', content: '{"compilerOptions":{"types":["legacy"]}}' },
        { path: 'package.json', content: '{"description":"legacy","devDependencies":{"alias":"npm:legacy@1"}}' },
        { path: 'sub/package.json', content: '{"dependencies":{"legacy":' },
      ],
    });
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ filePath: 'package.json', category: 'prohibited-dependency' }),
      expect.objectContaining({ filePath: 'sub/package.json', category: 'manifest-dependency-evidence-unavailable' }),
    ]));
    expect(result.findings).toHaveLength(2);
  });

  it('finds decoded Cargo and Maven names without mistaking metadata for a declaration', async () => {
    const res = await prohibitedDepsGate.run({
      treeOid: TREE_OID,
      prohibitedDependencies: ['unrelated', 'legacy', 'old-lib'],
      manifests: [
        {
          path: 'Cargo.toml',
          content: '[package]\ndescription = "unrelated"\n[target.\'cfg(unix)\'.\'dev-dependencies\']\nlegacy_alias = { package = "le\\u0067acy", version = "1" }',
        },
        {
          path: 'pom.xml',
          content: `<project xmlns="http://maven.apache.org/POM/4.0.0">
            <artifactId>unrelated</artifactId>
            <dependencies><dependency><groupId>com.example</groupId><artifactId>old-&#108;ib</artifactId></dependency></dependencies>
          </project>`,
        },
      ],
    });
    expect(res.findings.map((finding) => finding.id)).toEqual([
      'prohibited-dep:Cargo.toml:legacy',
      'prohibited-dep:pom.xml:old-lib',
    ]);
  });
  it('detects prohibited dependencies across Cargo.toml, package.json, and .csproj', async () => {
    const res = await prohibitedDepsGate.run({
      treeOid: TREE_OID,
      prohibitedDependencies: ['libz-sys', 'ffi-napi', 'LegacyNative'],
      manifests: [
        {
          path: 'crates/core/Cargo.toml',
          content: '[package]\nname = "core"\n\n[dependencies]\n# libz-sys commented out\nlibz-sys = "1.1"\n',
        },
        {
          path: 'packages/web/package.json',
          content: JSON.stringify({ name: 'web', dependencies: { 'ffi-napi': '^4.0.0' } }, null, 2),
        },
        {
          path: 'src/Core/Core.csproj',
          content: '<Project>\n  <ItemGroup>\n    <PackageReference Include="LegacyNative" Version="1.0.0" />\n  </ItemGroup>\n</Project>',
        },
      ],
    });

    expect(res.passed).toBe(false);
    expect(res.findings).toHaveLength(3);
    expect(res.findings.map((f) => f.filePath)).toEqual([
      'crates/core/Cargo.toml',
      'packages/web/package.json',
      'src/Core/Core.csproj',
    ]);
  });

  it('passes when no prohibited dependencies are present or when covered by an explicit operator waiver', async () => {
    const res = await prohibitedDepsGate.run({
      treeOid: TREE_OID,
      prohibitedDependencies: ['libz-sys', 'openssl-sys'],
      manifests: [
        {
          path: 'crates/core/Cargo.toml',
          content: '[dependencies]\nserde = "1.0"\nlibz-sys = "1.1"\n',
        },
      ],
      waivers: [{ id: 'W-1', scope: 'dep:libz-sys', reason: 'Temporary bridge approved by security' }],
    });

    expect(res.passed).toBe(true);
    expect(res.findings).toHaveLength(0);
  });
});

describe('externalDepsGuardGate', () => {
  it('fails closed on unsupported or malformed manifests without treating tsconfig as a dependency manifest', async () => {
    const result = await externalDepsGuardGate.run({
      treeOid: TREE_OID,
      allowExternalDependencies: false,
      manifests: [
        { path: 'tsconfig.json', content: '{"compilerOptions":{"types":["legacy"]}}' },
        { path: 'deno.json', content: '{"imports":{"legacy":"npm:legacy@1"}}' },
        { path: 'package.json', content: '{"dependencies": []}' },
        { path: 'Cargo.toml', content: '[dependencies]\nserde = { version = "1.0"' },
        { path: 'go.mod', content: 'module example.com/m\nrequire (\n example.com/u v1.0.0' },
        { path: 'Core.csproj', content: '<Project><PackageReference Include="$(ComputedRef)" /></Project>' },
      ],
    });
    expect(result.passed).toBe(false);
    expect(result.findings.map(({ category }) => category)).toEqual(Array(5).fill('manifest-dependency-evidence-unavailable'));
    expect(result.evidence).toMatchObject({
      nonDependencyManifests: ['tsconfig.json'],
      unavailableManifests: ['deno.json', 'package.json', 'Cargo.toml', 'go.mod', 'Core.csproj'].map((path) => ({ path })),
      violations: 0,
    });
  });

  it('uses parsed source kinds and does not mistake aliases or arbitrary strings for local dependencies', async () => {
    const result = await externalDepsGuardGate.run({
      treeOid: TREE_OID,
      allowExternalDependencies: false,
      workspacePackageNames: ['workspace-js', 'workspace-rs'],
      manifests: [
        {
          path: 'Cargo.toml',
          content: `[dependencies]
            workspace-rs = { version = "1", features = ["path = 'not-a-source'"] }
            local = { "path" = "./local" }
            [workspace.dependencies]
            workspace_external = { package = "real-external", version = "2" }`,
        },
        {
          path: 'package.json',
          content: '{"dependencies":{"workspace-js":"^1.0.0","local":"file:./local","alias":"npm:@scope/actual@2"}}',
        },
        {
          path: 'go.mod',
          content: `module example.com/m
            require ( // a block comment is not a dependency
              "example.com/local" v1.0.0 // indirect
              example.com/old v1.0.0
            )
            replace example.com/local => ./local
            replace example.com/old v1.0.0 => example.com/actual v1.2.3`,
        },
        {
          path: 'src/Core.csproj',
          content: `<Project>
            <PropertyGroup><Example>Unrelated</Example></PropertyGroup>
            <ItemGroup><PackageReference Include="Pa&#99;kage" /><PackageReference Update="NotADeclaration" /></ItemGroup>
          </Project>`,
        },
      ],
    });
    expect(result.findings.map((finding) => finding.id)).toEqual([
      'external-dep:Cargo.toml:workspace-rs',
      'external-dep:Cargo.toml:real-external',
      'external-dep:package.json:@scope/actual',
      'external-dep:go.mod:example.com/actual',
      'external-dep:src/Core.csproj:Package',
    ]);
  });

  it('only treats relative path dependencies inside the candidate repository as workspace-local', async () => {
    const result = await externalDepsGuardGate.run({
      treeOid: TREE_OID,
      allowExternalDependencies: false,
      manifests: [
        {
          path: 'crates/core/Cargo.toml',
          content: `[dependencies]
            local = { path = "../shared" }
            escape = { path = "../../../outside" }
            absolute = { path = 'C:\\outside' }`,
        },
        {
          path: 'b/site/package.json',
          content: '{"dependencies":{"internal":"file:%2e%2e/%2e%2e/shared","escape":"file:%2e%2e/%2e%2e/%2e%2e/outside"}}',
        },
        {
          path: 'modules/go.work',
          content: 'go 1.24.0\nuse ./local\nuse ../../outside\nreplace example.com/u => /outside\n',
        },
      ],
    });
    expect(result.findings.map(({ id }) => id.split(':').at(-1))).toEqual([
      'escape', 'absolute', 'escape', '../../outside', 'example.com/u',
    ]);
    expect(result.findings.every(({ message }) => message.includes('path does not resolve inside the candidate repository'))).toBe(true);
  });
});

describe('symbolCoverageGate', () => {
  it('fails closed when assignedSymbols is empty by default', async () => {
    const res = await symbolCoverageGate.run({
      treeOid: TREE_OID,
      assignedSymbols: [],
      mappedSymbols: {},
    });

    expect(res.passed).toBe(false);
    expect(res.findings[0]?.category).toBe('empty-symbol-coverage');
  });

  it('passes when every assigned symbol is mapped or explicitly waived, and fails on uncovered symbols', async () => {
    const passing = await symbolCoverageGate.run({
      treeOid: TREE_OID,
      assignedSymbols: ['parse_header', 'decode_block', 'legacy_debug_dump'],
      mappedSymbols: {
        parse_header: 'Header::parse',
        decode_block: ['Block::decode', 'Block::validate'],
      },
      waivers: [{ id: 'W-SYM', scope: 'symbol:legacy_debug_dump', reason: 'Removed debug CLI helper' }],
    });
    expect(passing.passed).toBe(true);
    expect(passing.evidence?.['mappedCount']).toBe(2);
    expect(passing.evidence?.['waivedCount']).toBe(1);

    const failing = await symbolCoverageGate.run({
      treeOid: TREE_OID,
      assignedSymbols: ['parse_header', 'missing_fn'],
      mappedSymbols: { parse_header: 'Header::parse', missing_fn: '' },
    });
    expect(failing.passed).toBe(false);
    expect(failing.findings).toHaveLength(1);
    expect(failing.findings[0]?.category).toBe('uncovered-symbol');
    expect(failing.findings[0]?.message).toContain('missing_fn');
  });

  it('reports coverage as unverified, not passed, when no target symbol observation exists', async () => {
    const unobserved = await symbolCoverageGate.run({ treeOid: TREE_OID, assignedSymbols: ['parse_header', 'legacy_debug_dump'], waivers: [{ id: 'W-SYM', scope: 'symbol:legacy_debug_dump', reason: 'removed' }] });
    expect(unobserved.evidence).toMatchObject({ coverageStatus: 'unverified', unverifiedSymbols: ['parse_header'], waivedCount: 1 });
    expect(deferUnverifiedSymbolCoverage(unobserved)).toMatchObject({ passed: true, deferred: true });

    const allWaived = await symbolCoverageGate.run({ treeOid: TREE_OID, assignedSymbols: ['legacy_debug_dump'], waivers: [{ id: 'W-SYM', scope: 'symbol:legacy_debug_dump', reason: 'removed' }] });
    expect(deferUnverifiedSymbolCoverage(allWaived).deferred).toBeUndefined();
  });
});
