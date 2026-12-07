import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, rm, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { generateScaffold, ScaffoldOptions } from '../../src/core/scaffold.js';
import type { CompilationUnit } from '../../src/agents/types.js';
import { createSilentLogger } from '../helpers/mocks.js';

function makeUnits(): CompilationUnit[] {
  return [
    {
      id: 'core',
      name: 'Core Library',
      targetPath: 'crates/mylib-core',
      sourceFiles: ['src/core.c', 'src/util.c'],
      dependsOn: [],
    },
    {
      id: 'compress',
      name: 'Compression',
      targetPath: 'crates/mylib-compress',
      sourceFiles: ['src/compress.c'],
      dependsOn: ['core'],
    },
  ];
}

function makeSingleRootUnit(targetPath = '.'): CompilationUnit[] {
  return [
    {
      id: 'main',
      name: 'Main Application',
      targetPath,
      sourceFiles: ['src/main.c', 'src/util.c'],
      dependsOn: [],
    },
  ];
}

function baseOptions(
  outputPath: string,
  lang: string,
  compilationUnits: CompilationUnit[] = makeUnits(),
): ScaffoldOptions {
  return {
    outputPath,
    targetLanguage: lang,
    projectName: 'test-project',
    compilationUnits,
  };
}

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch { return false; }
}

async function isDir(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory(); } catch { return false; }
}

const STUB_MARKERS = /auto-generated scaffold|will be filled|TODO|FIXME|not implemented|placeholder|stub/i;

describe('generateScaffold', () => {
  let tempDir: string;
  let logger: ReturnType<typeof createSilentLogger>;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-scaffold-'));
    logger = createSilentLogger(tempDir);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('rejects nonlocal unit directories and multi-component artifact IDs before creating any scaffold', async () => {
    const target = join(tempDir, 'target');
    for (const [id, targetPath] of [['safe', '../sibling'], ['safe', '.Git/data'], ['units/one', 'unit']]) {
      const units = [{ ...makeUnits()[0]!, id: id!, targetPath: targetPath! }];
      await expect(generateScaffold(baseOptions(target, 'typescript', units), logger)).rejects.toThrow(/unit.*(targetPath|safe path)/i);
      expect(await exists(target)).toBe(false);
    }
  });

  // ─── Rust ──────────────────────────────────────────────────────────

  describe('Rust scaffold', () => {
    it('should create workspace Cargo.toml and per-crate structure without stub comments', async () => {
      const result = await generateScaffold(baseOptions(tempDir, 'rust'), logger);

      expect(result.filesCreated).toBeGreaterThan(0);

      // Root Cargo.toml
      const rootCargo = await readFile(join(tempDir, 'Cargo.toml'), 'utf-8');
      expect(rootCargo).toContain('[workspace]');
      expect(rootCargo).toContain('edition = "2021"');
      expect(rootCargo).toContain('crates/mylib-core');
      expect(rootCargo).toContain('crates/mylib-compress');

      // Per-crate Cargo.toml uses unit.id as package name
      const coreCargo = await readFile(join(tempDir, 'crates/mylib-core/Cargo.toml'), 'utf-8');
      expect(coreCargo).toContain('name = "core"');

      const compressCargo = await readFile(join(tempDir, 'crates/mylib-compress/Cargo.toml'), 'utf-8');
      expect(compressCargo).toContain('name = "compress"');
      expect(compressCargo).toContain('core = { path = "../mylib-core" }');

      // lib.rs targets exist without placeholder/stub markers
      const coreLib = await readFile(join(tempDir, 'crates/mylib-core/src/lib.rs'), 'utf-8');
      const compressLib = await readFile(join(tempDir, 'crates/mylib-compress/src/lib.rs'), 'utf-8');
      expect(coreLib).toBe('//! Core Library\n');
      expect(compressLib).toBe('//! Compression\n');
      expect(coreLib).not.toMatch(STUB_MARKERS);
      expect(compressLib).not.toMatch(STUB_MARKERS);
    });

    it('should create a single-package Cargo.toml when single unit targets "." or "./"', async () => {
      for (const targetPath of ['.', './']) {
        const dir = await mkdtemp(join(tmpdir(), 'aamf-rust-single-'));
        try {
          const result = await generateScaffold(
            baseOptions(dir, 'rust', makeSingleRootUnit(targetPath)),
            logger,
          );

          expect(result.filesCreated).toBe(2);
          const rootCargo = await readFile(join(dir, 'Cargo.toml'), 'utf-8');
          expect(rootCargo).toContain('[package]');
          expect(rootCargo).toContain('name = "test-project"');
          expect(rootCargo).toContain('edition = "2021"');
          expect(rootCargo).not.toContain('[workspace]');
          expect(rootCargo).not.toContain('members');

          const libRs = await readFile(join(dir, 'src/lib.rs'), 'utf-8');
          expect(libRs).toBe('//! Main Application\n');
          expect(libRs).not.toMatch(STUB_MARKERS);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    });

    it('should handle a root unit alongside sub-crates without putting "." in members', async () => {
      const units: CompilationUnit[] = [
        { id: 'app', name: 'App', targetPath: '.', sourceFiles: ['main.c'], dependsOn: ['helper'] },
        { id: 'helper', name: 'Helper', targetPath: 'crates/helper', sourceFiles: ['helper.c'], dependsOn: [] },
      ];
      await generateScaffold(baseOptions(tempDir, 'rust', units), logger);

      const rootCargo = await readFile(join(tempDir, 'Cargo.toml'), 'utf-8');
      expect(rootCargo).toContain('[workspace]');
      expect(rootCargo).toContain('"crates/helper"');
      expect(rootCargo).not.toContain('"."');
      expect(rootCargo).toContain('[package]');
      expect(rootCargo).toContain('name = "test-project"');
      expect(rootCargo).toContain('helper = { path = "crates/helper" }');
      expect(await exists(join(tempDir, 'src/lib.rs'))).toBe(true);
      expect(await exists(join(tempDir, 'crates/helper/src/lib.rs'))).toBe(true);
    });

    it('should name sub-crates using unit.id so crates/core does not shadow std::core', async () => {
      const units: CompilationUnit[] = [
        { id: 'sqlite-core', name: 'SQLite Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
        { id: 'sqlite-engine', name: 'SQLite Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: ['sqlite-core'] },
      ];
      await generateScaffold(baseOptions(tempDir, 'rust', units), logger);

      const coreCargo = await readFile(join(tempDir, 'crates/core/Cargo.toml'), 'utf-8');
      expect(coreCargo).toContain('name = "sqlite-core"');
      expect(coreCargo).not.toContain('name = "core"');

      const engineCargo = await readFile(join(tempDir, 'crates/engine/Cargo.toml'), 'utf-8');
      expect(engineCargo).toContain('name = "sqlite-engine"');
      expect(engineCargo).toContain('sqlite-core = { path = "../core" }');
    });

    it('should assign distinct Cargo package names when two units share the same directory basename', async () => {
      const units: CompilationUnit[] = [
        { id: 'libs-common', name: 'Libs Common', targetPath: 'libs/common', sourceFiles: ['src/a.c'], dependsOn: [] },
        { id: 'tools-common', name: 'Tools Common', targetPath: 'tools/common', sourceFiles: ['src/b.c'], dependsOn: ['libs-common'] },
      ];
      await generateScaffold(baseOptions(tempDir, 'rust', units), logger);

      const libsCargo = await readFile(join(tempDir, 'libs/common/Cargo.toml'), 'utf-8');
      expect(libsCargo).toContain('name = "libs-common"');

      const toolsCargo = await readFile(join(tempDir, 'tools/common/Cargo.toml'), 'utf-8');
      expect(toolsCargo).toContain('name = "tools-common"');
      expect(toolsCargo).toContain('libs-common = { path = "../../libs/common" }');
    });

    it('should sanitize non-Cargo unit IDs and disambiguate sanitized collisions consistently', async () => {
      const units: CompilationUnit[] = [
        { id: '123.core', name: 'Numeric Core', targetPath: 'crates/a', sourceFiles: ['src/a.c'], dependsOn: [] },
        { id: 'foo.bar', name: 'Foo Bar Dotted', targetPath: 'crates/b', sourceFiles: ['src/b.c'], dependsOn: ['123.core'] },
        { id: 'foo-bar', name: 'Foo Bar Dashed', targetPath: 'crates/c', sourceFiles: ['src/c.c'], dependsOn: ['foo.bar'] },
      ];
      await generateScaffold(baseOptions(tempDir, 'rust', units), logger);

      const cargoA = await readFile(join(tempDir, 'crates/a/Cargo.toml'), 'utf-8');
      expect(cargoA).toContain('name = "crate-123-core"');

      const cargoB = await readFile(join(tempDir, 'crates/b/Cargo.toml'), 'utf-8');
      expect(cargoB).toContain('name = "foo-bar"');
      expect(cargoB).toContain('crate-123-core = { path = "../a" }');

      const cargoC = await readFile(join(tempDir, 'crates/c/Cargo.toml'), 'utf-8');
      expect(cargoC).toContain('name = "foo-bar-2"');
      expect(cargoC).toContain('foo-bar = { path = "../b" }');
    });

    it('should disambiguate Cargo package collisions across hyphen/underscore and case differences', async () => {
      const units: CompilationUnit[] = [
        { id: 'foo_bar', name: 'Underscore', targetPath: 'crates/a', sourceFiles: ['src/a.c'], dependsOn: [] },
        { id: 'foo.bar', name: 'Dotted', targetPath: 'crates/b', sourceFiles: ['src/b.c'], dependsOn: ['foo_bar'] },
        { id: 'foo-bar', name: 'Dashed', targetPath: 'crates/c', sourceFiles: ['src/c.c'], dependsOn: ['foo.bar'] },
        { id: 'Foo-Bar', name: 'Mixed Case', targetPath: 'crates/d', sourceFiles: ['src/d.c'], dependsOn: ['foo-bar'] },
      ];
      await generateScaffold(baseOptions(tempDir, 'rust', units), logger);

      const cargoA = await readFile(join(tempDir, 'crates/a/Cargo.toml'), 'utf-8');
      expect(cargoA).toContain('name = "foo_bar"');

      const cargoB = await readFile(join(tempDir, 'crates/b/Cargo.toml'), 'utf-8');
      expect(cargoB).toContain('name = "foo-bar-2"');
      expect(cargoB).toContain('foo_bar = { path = "../a" }');

      const cargoC = await readFile(join(tempDir, 'crates/c/Cargo.toml'), 'utf-8');
      expect(cargoC).toContain('name = "foo-bar-3"');
      expect(cargoC).toContain('foo-bar-2 = { path = "../b" }');

      const cargoD = await readFile(join(tempDir, 'crates/d/Cargo.toml'), 'utf-8');
      expect(cargoD).toContain('name = "Foo-Bar-4"');
      expect(cargoD).toContain('foo-bar-3 = { path = "../c" }');
    });
  });

  // ─── C# ────────────────────────────────────────────────────────────

  describe('C# scaffold', () => {
    it('should create solution file and per-project .csproj for multi-unit projects', async () => {
      const result = await generateScaffold(baseOptions(tempDir, 'csharp'), logger);

      expect(result.filesCreated).toBeGreaterThan(0);

      // .sln
      const sln = await readFile(join(tempDir, 'test-project.sln'), 'utf-8');
      expect(sln).toContain('Visual Studio Solution');
      expect(sln).toContain('crates/mylib-core/mylib-core.csproj');
      expect(sln).toContain('crates/mylib-compress/mylib-compress.csproj');

      // .csproj for core and compress
      const coreCsproj = await readFile(
        join(tempDir, 'crates/mylib-core/mylib-core.csproj'), 'utf-8',
      );
      expect(coreCsproj).toContain('<Project Sdk="Microsoft.NET.Sdk">');
      expect(coreCsproj).toContain('<TargetFramework>net8.0</TargetFramework>');
      expect(coreCsproj).toContain('<ImplicitUsings>enable</ImplicitUsings>');
      expect(coreCsproj).toContain('<Nullable>enable</Nullable>');

      const compressCsproj = await readFile(
        join(tempDir, 'crates/mylib-compress/mylib-compress.csproj'), 'utf-8',
      );
      expect(compressCsproj).toContain('<ProjectReference Include="../mylib-core/mylib-core.csproj" />');
    });

    it('should handle single-unit project at "." cleanly without .sln or ./ prefix', async () => {
      for (const targetPath of ['.', './']) {
        const dir = await mkdtemp(join(tmpdir(), 'aamf-cs-single-'));
        try {
          const result = await generateScaffold(
            baseOptions(dir, 'csharp', makeSingleRootUnit(targetPath)),
            logger,
          );

          expect(result.filesCreated).toBe(1);
          expect(await exists(join(dir, 'test-project.sln'))).toBe(false);
          expect(await exists(join(dir, '..csproj'))).toBe(false);

          const csproj = await readFile(join(dir, 'test-project.csproj'), 'utf-8');
          expect(csproj).toContain('<Project Sdk="Microsoft.NET.Sdk">');
          expect(csproj).toContain('<TargetFramework>net8.0</TargetFramework>');
          expect(csproj).toContain('<ImplicitUsings>enable</ImplicitUsings>');
          expect(csproj).toContain('<Nullable>enable</Nullable>');
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    });

    it('should handle root unit inside multi-unit C# solution without ./ prefix', async () => {
      const units: CompilationUnit[] = [
        { id: 'app', name: 'App', targetPath: '.', sourceFiles: ['main.c'], dependsOn: ['lib'] },
        { id: 'lib', name: 'Lib', targetPath: 'src/MyLib', sourceFiles: ['lib.c'], dependsOn: [] },
      ];
      await generateScaffold(baseOptions(tempDir, 'csharp', units), logger);

      const sln = await readFile(join(tempDir, 'test-project.sln'), 'utf-8');
      expect(sln).toContain('"test-project", "test-project.csproj"');
      expect(sln).not.toContain('./test-project.csproj');
      expect(sln).toContain('"MyLib", "src/MyLib/MyLib.csproj"');

      const rootCsproj = await readFile(join(tempDir, 'test-project.csproj'), 'utf-8');
      expect(rootCsproj).toContain('<ProjectReference Include="src/MyLib/MyLib.csproj" />');
    });

    it('should use custom target framework when specified', async () => {
      const opts: ScaffoldOptions = {
        ...baseOptions(tempDir, 'csharp'),
        targetFramework: 'net9.0',
      };
      await generateScaffold(opts, logger);

      const csproj = await readFile(
        join(tempDir, 'crates/mylib-core/mylib-core.csproj'), 'utf-8',
      );
      expect(csproj).toContain('net9.0');
    });
  });

  // ─── Go ────────────────────────────────────────────────────────────

  describe('Go scaffold', () => {
    it('should create go.mod and package directories without orphan doc.go stubs', async () => {
      const result = await generateScaffold(baseOptions(tempDir, 'go'), logger);

      expect(result.filesCreated).toBe(1);

      const goMod = await readFile(join(tempDir, 'go.mod'), 'utf-8');
      expect(goMod).toContain('module test-project');
      expect(goMod).toMatch(/^go 1\.2\d/m);

      expect(await isDir(join(tempDir, 'crates/mylib-core'))).toBe(true);
      expect(await isDir(join(tempDir, 'crates/mylib-compress'))).toBe(true);
      expect(await exists(join(tempDir, 'crates/mylib-core/doc.go'))).toBe(false);
      expect(await exists(join(tempDir, 'crates/mylib-compress/doc.go'))).toBe(false);
    });

    it('should handle single-unit Go project at "." without orphan doc.go stub', async () => {
      const result = await generateScaffold(
        baseOptions(tempDir, 'go', makeSingleRootUnit('.')),
        logger,
      );

      expect(result.filesCreated).toBe(1);
      const goMod = await readFile(join(tempDir, 'go.mod'), 'utf-8');
      expect(goMod).toContain('module test-project');
      expect(await exists(join(tempDir, 'doc.go'))).toBe(false);
    });
  });

  // ─── TypeScript ────────────────────────────────────────────────────

  describe('TypeScript scaffold', () => {
    it('should create single-package TypeScript project cleanly when unit targets "." or "./"', async () => {
      for (const targetPath of ['.', './']) {
        const dir = await mkdtemp(join(tmpdir(), 'aamf-ts-single-'));
        try {
          const result = await generateScaffold(
            baseOptions(dir, 'typescript', makeSingleRootUnit(targetPath)),
            logger,
          );

          expect(result.filesCreated).toBe(2);

          const rootPkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf-8'));
          expect(rootPkg.name).toBe('test-project');
          expect(rootPkg.type).toBe('module');
          expect(rootPkg.workspaces).toBeUndefined();
          expect(rootPkg.scripts).toEqual({
            build: 'tsc',
            test: 'vitest run',
          });

          const tsconfig = JSON.parse(await readFile(join(dir, 'tsconfig.json'), 'utf-8'));
          expect(tsconfig.compilerOptions.module).toBe('node16');
          expect(tsconfig.compilerOptions.moduleResolution).toBe('node16');
          expect(tsconfig.compilerOptions.rootDir).toBe('src');
          expect(tsconfig.compilerOptions.outDir).toBe('dist');
          expect(tsconfig.include).toEqual(['src']);
          expect(tsconfig.references).toBeUndefined();

          expect(await isDir(join(dir, 'src'))).toBe(true);
          expect(await exists(join(dir, 'src/index.ts'))).toBe(false);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    });

    it('should create multi-unit ESM workspace with composite tsconfigs and no src/index.ts stubs', async () => {
      const result = await generateScaffold(baseOptions(tempDir, 'typescript'), logger);

      expect(result.filesCreated).toBe(6);

      const rootPkg = JSON.parse(await readFile(join(tempDir, 'package.json'), 'utf-8'));
      expect(rootPkg.type).toBe('module');
      expect(rootPkg.workspaces).toEqual(['crates/mylib-core', 'crates/mylib-compress']);
      expect(rootPkg.scripts).toEqual({
        build: 'tsc -b',
        test: 'vitest run',
      });

      const rootTsConfig = JSON.parse(await readFile(join(tempDir, 'tsconfig.json'), 'utf-8'));
      expect(rootTsConfig.files).toEqual([]);
      expect(rootTsConfig.references).toEqual([
        { path: 'crates/mylib-core' },
        { path: 'crates/mylib-compress' },
      ]);

      // Per-package manifests use sanitized unit.id under the project scope
      const corePkg = JSON.parse(
        await readFile(join(tempDir, 'crates/mylib-core/package.json'), 'utf-8'),
      );
      expect(corePkg.name).toBe('@test-project/core');
      expect(corePkg.type).toBe('module');
      expect(corePkg.scripts).toEqual({ build: 'tsc -b' });
      expect(corePkg.dependencies).toEqual({});

      const coreTsConfig = JSON.parse(
        await readFile(join(tempDir, 'crates/mylib-core/tsconfig.json'), 'utf-8'),
      );
      expect(coreTsConfig.compilerOptions.composite).toBe(true);
      expect(coreTsConfig.compilerOptions.rootDir).toBe('src');
      expect(coreTsConfig.compilerOptions.outDir).toBe('dist');
      expect(coreTsConfig.include).toEqual(['src']);
      expect(coreTsConfig.references).toBeUndefined();

      const compressPkg = JSON.parse(
        await readFile(join(tempDir, 'crates/mylib-compress/package.json'), 'utf-8'),
      );
      expect(compressPkg.name).toBe('@test-project/compress');
      expect(compressPkg.type).toBe('module');
      expect(compressPkg.dependencies).toEqual({
        '@test-project/core': 'workspace:*',
      });

      const compressTsConfig = JSON.parse(
        await readFile(join(tempDir, 'crates/mylib-compress/tsconfig.json'), 'utf-8'),
      );
      expect(compressTsConfig.compilerOptions.composite).toBe(true);
      expect(compressTsConfig.references).toEqual([{ path: '../mylib-core' }]);

      // src/ directories created without orphan src/index.ts stubs
      expect(await isDir(join(tempDir, 'crates/mylib-core/src'))).toBe(true);
      expect(await isDir(join(tempDir, 'crates/mylib-compress/src'))).toBe(true);
      expect(await exists(join(tempDir, 'crates/mylib-core/src/index.ts'))).toBe(false);
      expect(await exists(join(tempDir, 'crates/mylib-compress/src/index.ts'))).toBe(false);
    });

    it('should defensively omit "." from workspaces and tsconfig references in multi-unit lists', async () => {
      const units: CompilationUnit[] = [
        { id: 'app', name: 'App', targetPath: '.', sourceFiles: ['main.py'], dependsOn: ['utils'] },
        { id: 'utils', name: 'Utils', targetPath: 'packages/utils', sourceFiles: ['utils.py'], dependsOn: [] },
      ];
      await generateScaffold(baseOptions(tempDir, 'typescript', units), logger);

      const rootPkg = JSON.parse(await readFile(join(tempDir, 'package.json'), 'utf-8'));
      expect(rootPkg.type).toBe('module');
      expect(rootPkg.workspaces).toEqual(['packages/utils']);
      expect(rootPkg.workspaces).not.toContain('.');

      const rootTsConfig = JSON.parse(await readFile(join(tempDir, 'tsconfig.json'), 'utf-8'));
      expect(rootTsConfig.include).toEqual(['src']);
      expect(rootTsConfig.references).toEqual([{ path: 'packages/utils' }]);

      expect(await isDir(join(tempDir, 'src'))).toBe(true);
      expect(await isDir(join(tempDir, 'packages/utils/src'))).toBe(true);
      expect(await exists(join(tempDir, 'src/index.ts'))).toBe(false);
      expect(await exists(join(tempDir, 'packages/utils/src/index.ts'))).toBe(false);
    });

    it('should assign distinct scoped package names when units share a basename and disambiguate sanitized collisions', async () => {
      const units: CompilationUnit[] = [
        { id: 'libs-common', name: 'Libs Common', targetPath: 'libs/common', sourceFiles: ['a.c'], dependsOn: [] },
        { id: 'tools-common', name: 'Tools Common', targetPath: 'tools/common', sourceFiles: ['b.c'], dependsOn: ['libs-common'] },
        { id: 'Foo-Bar', name: 'Mixed Case', targetPath: 'packages/a', sourceFiles: ['c.c'], dependsOn: ['tools-common'] },
        { id: 'foo..bar', name: 'Double Dot', targetPath: 'packages/b', sourceFiles: ['d.c'], dependsOn: ['Foo-Bar'] },
        { id: 'foo-bar', name: 'Lower Dashed', targetPath: 'packages/c', sourceFiles: ['e.c'], dependsOn: ['foo..bar'] },
      ];
      await generateScaffold(baseOptions(tempDir, 'typescript', units), logger);

      const libsPkg = JSON.parse(await readFile(join(tempDir, 'libs/common/package.json'), 'utf-8'));
      expect(libsPkg.name).toBe('@test-project/libs-common');

      const toolsPkg = JSON.parse(await readFile(join(tempDir, 'tools/common/package.json'), 'utf-8'));
      expect(toolsPkg.name).toBe('@test-project/tools-common');
      expect(toolsPkg.dependencies).toEqual({ '@test-project/libs-common': 'workspace:*' });

      const pkgA = JSON.parse(await readFile(join(tempDir, 'packages/a/package.json'), 'utf-8'));
      expect(pkgA.name).toBe('@test-project/foo-bar');
      expect(pkgA.dependencies).toEqual({ '@test-project/tools-common': 'workspace:*' });

      const pkgB = JSON.parse(await readFile(join(tempDir, 'packages/b/package.json'), 'utf-8'));
      expect(pkgB.name).toBe('@test-project/foo-bar-2');
      expect(pkgB.dependencies).toEqual({ '@test-project/foo-bar': 'workspace:*' });

      const pkgC = JSON.parse(await readFile(join(tempDir, 'packages/c/package.json'), 'utf-8'));
      expect(pkgC.name).toBe('@test-project/foo-bar-3');
      expect(pkgC.dependencies).toEqual({ '@test-project/foo-bar-2': 'workspace:*' });
    });
  });

  // ─── Generic / unknown ────────────────────────────────────────────

  describe('Generic scaffold', () => {
    it('should create directories and READMEs for unknown languages', async () => {
      const result = await generateScaffold(baseOptions(tempDir, 'haskell'), logger);

      expect(result.filesCreated).toBeGreaterThan(0);
      const readme = await readFile(join(tempDir, 'crates/mylib-core/README.md'), 'utf-8');
      expect(readme).toContain('# Core Library');
      expect(readme).not.toMatch(STUB_MARKERS);
    });
  });

  // ─── Idempotency ──────────────────────────────────────────────────

  describe('idempotency', () => {
    it('should not overwrite existing files on re-run', async () => {
      const opts = baseOptions(tempDir, 'typescript');

      const first = await generateScaffold(opts, logger);
      expect(first.filesCreated).toBeGreaterThan(0);
      expect(first.filesSkipped).toBe(0);

      // Mutate an existing manifest and confirm re-run leaves it intact
      const pkgPath = join(tempDir, 'package.json');
      await writeFile(pkgPath, '{"name":"custom-modified"}\n', 'utf-8');

      const second = await generateScaffold(opts, logger);
      expect(second.filesCreated).toBe(0);
      expect(second.filesSkipped).toBe(first.filesCreated);
      expect(await readFile(pkgPath, 'utf-8')).toBe('{"name":"custom-modified"}\n');
    });
  });

  // ─── Validation guards ────────────────────────────────────────────

  describe('compilation-unit validation', () => {
    it('should reject cyclic compilation units before writing manifests', async () => {
      const cyclicUnits: CompilationUnit[] = [
        {
          id: 'a',
          name: 'Crate A',
          targetPath: 'crates/a',
          sourceFiles: ['src/a.c'],
          dependsOn: ['b'],
        },
        {
          id: 'b',
          name: 'Crate B',
          targetPath: 'crates/b',
          sourceFiles: ['src/b.c'],
          dependsOn: ['a'],
        },
      ];

      await expect(
        generateScaffold(baseOptions(tempDir, 'rust', cyclicUnits), logger),
      ).rejects.toThrow(/Compilation unit dependency cycle detected.*a <-> b/);
      expect(await exists(join(tempDir, 'Cargo.toml'))).toBe(false);
    });

    it('should reject unknown dependsOn references before writing manifests', async () => {
      const badUnits: CompilationUnit[] = [
        {
          id: 'a',
          name: 'Crate A',
          targetPath: 'crates/a',
          sourceFiles: ['src/a.c'],
          dependsOn: ['missing'],
        },
      ];

      await expect(
        generateScaffold(baseOptions(tempDir, 'rust', badUnits), logger),
      ).rejects.toThrow(/unknown dependency "missing"/);
      expect(await exists(join(tempDir, 'Cargo.toml'))).toBe(false);
    });
  });

  // ─── Empty units ──────────────────────────────────────────────────

  describe('empty units', () => {
    it('should be a no-op when no compilation units provided', async () => {
      const opts: ScaffoldOptions = {
        ...baseOptions(tempDir, 'rust'),
        compilationUnits: [],
      };
      const result = await generateScaffold(opts, logger);
      expect(result.filesCreated).toBe(0);
      expect(result.dirsCreated).toBe(0);
    });
  });
});
