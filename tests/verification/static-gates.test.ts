import { describe, expect, it } from 'vitest';
import { resolveLanguageMetadata } from '../../src/languages/metadata.js';
import {
  classifyUnifiedDiff,
  externalDepsGuardGate,
  ownedPathGuardGate,
  prohibitedDepsGate,
  stubAndFfiPolicyGate,
  symbolCoverageGate,
} from '../../src/verification/static-gates.js';

const TREE_OID = 'a'.repeat(40);
const RUST_PACK = resolveLanguageMetadata('rust');
const TS_PACK = resolveLanguageMetadata('typescript');
const CSHARP_PACK = resolveLanguageMetadata('csharp');

describe('classifyUnifiedDiff (fail-closed generic diff classifier)', () => {
  it('uses secondary source syntax and distinguishes test suppressions from production suppressions', () => {
    const diff = ['tools/loader.py', 'tools/test_loader.py'].map((path) =>
      `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+# noqa: F401\n`,
    ).join('');
    const result = classifyUnifiedDiff(diff, { strictLintPolicy: true, languagePack: RUST_PACK });
    expect(result.addedLintSuppressions).toMatchObject([
      { filePath: 'tools/loader.py', isTestFile: false },
      { filePath: 'tools/test_loader.py', isTestFile: true },
    ]);
    expect(result.rejectedLintSuppressions.map((hit) => hit.filePath)).toEqual(['tools/loader.py']);
  });
  it('classifies empty or pure whitespace/indentation edits as whitespace-only', () => {
    expect(classifyUnifiedDiff('').overall).toBe('whitespace-only');

    const diff = [
      'diff --git a/src/foo.rs b/src/foo.rs',
      '--- a/src/foo.rs',
      '+++ b/src/foo.rs',
      '@@ -1,3 +1,4 @@',
      ' fn foo() {',
      '-  let x = 1;',
      '+    let x = 1;',
      '+',
      ' }',
    ].join('\n');

    const result = classifyUnifiedDiff(diff);
    expect(result.overall).toBe('whitespace-only');
    expect(result.hasProductionChanges).toBe(false);
    expect(result.hasTestChanges).toBe(false);
  });

  it('classifies pure single-line comments as comment-only', () => {
    const diff = [
      'diff --git a/src/foo.rs b/src/foo.rs',
      '--- a/src/foo.rs',
      '+++ b/src/foo.rs',
      '@@ -1,2 +1,4 @@',
      ' fn foo() {}',
      '+// Explain invariant',
      '+// Second line',
    ].join('\n');

    const result = classifyUnifiedDiff(diff);
    expect(result.overall).toBe('comment-only');
    expect(result.hasProductionChanges).toBe(false);
  });

  it('classifies lint-suppression edits as lint-attr-only and flags strict lint violations on production code', () => {
    const rustLintDiff = [
      'diff --git a/crates/core/src/parser.rs b/crates/core/src/parser.rs',
      '--- a/crates/core/src/parser.rs',
      '+++ b/crates/core/src/parser.rs',
      '@@ -1,2 +1,3 @@',
      '+#[allow(dead_code)]',
      ' fn parse() {}',
    ].join('\n');

    const relaxed = classifyUnifiedDiff(rustLintDiff, { strictLintPolicy: false });
    expect(relaxed.overall).toBe('lint-attr-only');
    expect(relaxed.addedLintSuppressions).toHaveLength(1);
    expect(relaxed.lintPolicyViolated).toBe(false);

    const strict = classifyUnifiedDiff(rustLintDiff, { strictLintPolicy: true });
    expect(strict.overall).toBe('lint-attr-only');
    expect(strict.lintPolicyViolated).toBe(true);
    expect(strict.rejectedLintSuppressions).toHaveLength(1);
    expect(strict.hasProductionChanges).toBe(true);

    const jsLintDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,1 +1,2 @@',
      '+// eslint-disable-next-line @typescript-eslint/no-explicit-any',
      ' export const x = 1;',
    ].join('\n');
    expect(classifyUnifiedDiff(jsLintDiff, { strictLintPolicy: true }).lintPolicyViolated).toBe(true);

    const pyLintDiff = [
      'diff --git a/pkg/mod.py b/pkg/mod.py',
      '--- a/pkg/mod.py',
      '+++ b/pkg/mod.py',
      '@@ -1,1 +1,2 @@',
      '+# noqa: F401',
      ' x = 1',
    ].join('\n');
    expect(classifyUnifiedDiff(pyLintDiff, { strictLintPolicy: true }).lintPolicyViolated).toBe(true);
  });

  it('classifies changes strictly in test files as test-only', () => {
    const diff = [
      'diff --git a/tests/parser.test.ts b/tests/parser.test.ts',
      '--- a/tests/parser.test.ts',
      '+++ b/tests/parser.test.ts',
      '@@ -1,2 +1,5 @@',
      '+it("parses input", () => {',
      '+  expect(parse("a")).toBe(1);',
      '+});',
    ].join('\n');

    const result = classifyUnifiedDiff(diff);
    expect(result.overall).toBe('test-only');
    expect(result.hasTestChanges).toBe(true);
    expect(result.hasProductionChanges).toBe(false);
  });

  it('classifies production code edits as production-or-unknown', () => {
    const diff = [
      'diff --git a/crates/core/src/math.rs b/crates/core/src/math.rs',
      '--- a/crates/core/src/math.rs',
      '+++ b/crates/core/src/math.rs',
      '@@ -1,3 +1,3 @@',
      ' pub fn add(a: i32, b: i32) -> i32 {',
      '-    a - b',
      '+    a + b',
      ' }',
    ].join('\n');

    const result = classifyUnifiedDiff(diff);
    expect(result.overall).toBe('production-or-unknown');
    expect(result.hasProductionChanges).toBe(true);
  });

  it('fails closed as production-or-unknown on block comments, multiline strings, preprocessor directives, binary patches, and malformed diffs', () => {
    // Block comment ambiguity in hunk/context
    const blockCommentDiff = [
      'diff --git a/src/lib.c b/src/lib.c',
      '--- a/src/lib.c',
      '+++ b/src/lib.c',
      '@@ -1,2 +1,3 @@',
      ' /* start comment',
      '+// looks like single line comment inside block',
      ' */',
    ].join('\n');
    expect(classifyUnifiedDiff(blockCommentDiff).overall).toBe('production-or-unknown');

    // Multiline triple-quoted string ambiguity
    const multilineStringDiff = [
      'diff --git a/src/mod.py b/src/mod.py',
      '--- a/src/mod.py',
      '+++ b/src/mod.py',
      '@@ -1,2 +1,3 @@',
      ' s = """',
      '+# not a real comment inside multiline string',
      ' """',
    ].join('\n');
    expect(classifyUnifiedDiff(multilineStringDiff).overall).toBe('production-or-unknown');

    // C preprocessor directive starting with '#' is NOT a comment
    const preprocessorDiff = [
      'diff --git a/src/mod.c b/src/mod.c',
      '--- a/src/mod.c',
      '+++ b/src/mod.c',
      '@@ -1,1 +1,2 @@',
      '+#define FAST_PATH 1',
      ' int main() { return 0; }',
    ].join('\n');
    expect(classifyUnifiedDiff(preprocessorDiff).overall).toBe('production-or-unknown');

    // Binary patch
    const binaryDiff = [
      'diff --git a/assets/blob.bin b/assets/blob.bin',
      'Binary files a/assets/blob.bin and b/assets/blob.bin differ',
    ].join('\n');
    expect(classifyUnifiedDiff(binaryDiff).overall).toBe('production-or-unknown');

    // Unrecognized / malformed non-empty diff
    expect(classifyUnifiedDiff('not a valid unified diff at all').overall).toBe('production-or-unknown');
  });
});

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

  it('blocks manifest extensions (e.g. .csproj) and strict lint suppression additions', async () => {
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

    const lintDiff = [
      'diff --git a/crates/core/src/parser.rs b/crates/core/src/parser.rs',
      '--- a/crates/core/src/parser.rs',
      '+++ b/crates/core/src/parser.rs',
      '@@ -1,1 +1,2 @@',
      '+#[allow(unused_variables)]',
      ' pub fn parse() {}',
    ].join('\n');

    const lintRes = await ownedPathGuardGate.run({
      treeOid: TREE_OID,
      task: { id: 'task-lint', ownedPaths: ['crates/core/src/parser.rs'] },
      authoredDelta: { added: [], modified: ['crates/core/src/parser.rs'], deleted: [] },
      languagePack: RUST_PACK,
      unifiedDiff: lintDiff,
      strictLintPolicy: true,
    });
    expect(lintRes.passed).toBe(false);
    expect(lintRes.findings[0]?.category).toBe('prohibited-lint-suppression');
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

describe('stubAndFfiPolicyGate', () => {
  it('rejects unowned stubs and prohibited FFI when ffi=forbid', async () => {
    const res = await stubAndFfiPolicyGate.run({
      treeOid: TREE_OID,
      languagePack: RUST_PACK,
      policy: { ffi: 'forbid', waivers: [] },
      files: [
        {
          path: 'crates/core/src/decoder.rs',
          content: [
            '// todo!() in a comment should be ignored',
            'extern "C" { fn legacy_decode(); }',
            'pub fn decode() { todo!("finish me") }',
          ].join('\n'),
        },
      ],
    });

    expect(res.passed).toBe(false);
    expect(res.findings.map((f) => f.category)).toEqual(['prohibited-ffi', 'unowned-stub']);
  });

  it('enforces ffi=allow-internal on public boundary vs internal modules and respects operator waivers', async () => {
    const res = await stubAndFfiPolicyGate.run({
      treeOid: TREE_OID,
      languagePack: RUST_PACK,
      policy: {
        ffi: 'allow-internal',
        waivers: [{ id: 'W-STUB', scope: 'stub:crates/core/src/waived.rs', reason: 'Deferred optional codec' }],
      },
      internalFfiAllowedPaths: ['crates/core/src/internal'],
      publicBoundaryPaths: ['crates/core/src/public_api.rs'],
      files: [
        {
          path: 'crates/core/src/internal/sys.rs',
          content: 'extern "C" { fn native_call(); }',
        },
        {
          path: 'crates/core/src/waived.rs',
          content: 'pub fn opt() { unimplemented!() }',
        },
        {
          path: 'crates/core/src/public_api.rs',
          content: 'extern "C" { fn leaked_ffi(); }',
        },
      ],
    });

    expect(res.passed).toBe(false);
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]?.filePath).toBe('crates/core/src/public_api.rs');
    expect(res.findings[0]?.category).toBe('prohibited-ffi');
  });

  it('allows FFI under ffi=allow and works with TypeScript policy patterns', async () => {
    const res = await stubAndFfiPolicyGate.run({
      treeOid: TREE_OID,
      languagePack: TS_PACK,
      policy: { ffi: 'allow', waivers: [] },
      files: [
        {
          path: 'packages/core/src/native.ts',
          content: 'import ffi from "ffi-napi";\nexport const ok = 42;\n',
        },
      ],
    });
    expect(res.passed).toBe(true);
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
});
