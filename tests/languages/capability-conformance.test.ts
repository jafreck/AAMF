import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isProtectedManifestFilename,
  listBuiltInLanguageIds,
  resolveGenericModuleCandidates,
  resolveModuleCandidatesForPack,
  resolveRustModuleCandidates,
  resolveTargetLanguagePack,
  type LanguagePack,
  type LanguagePackOverrides,
} from '../../src/languages/index.js';
import { applyDeclarativeWiring } from '../../src/languages/wiring.js';
import { runPreflight, sanitizeStepBLeafWiringDelta } from '../../src/pipeline/index.js';
import { canSkipWideIntegration, migrationPolicy } from '../../src/policy/index.js';
import { parseMigrationSpec } from '../../src/spec/index.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'languages-tests', 'capability-conformance');
const createdDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Language Pack capability conformance', () => {
  it('registers consistent capability metadata, module resolution, and manifest detection across every built-in pack', () => {
    const ids = listBuiltInLanguageIds();
    expect(ids.length).toBeGreaterThanOrEqual(20);

    for (const id of ids) {
      const pack = resolveTargetLanguagePack(id);
      expect(pack.id).toBe(id);
      expect(pack.sourceExtension.startsWith('.')).toBe(true);
      expect(pack.estimatedLinesPerStub).toBeGreaterThanOrEqual(1);
      expect(typeof pack.scaffold).toBe('function');

      // Glob-reexport barrel capability consistency
      const isGlobBarrelPack = id === 'typescript' || id === 'javascript';
      expect(Boolean(pack.requiresExplicitBarrelIntegration)).toBe(isGlobBarrelPack);
      expect(Boolean(pack.dropLeafWiringModules)).toBe(isGlobBarrelPack);

      // Every declared manifest filename and extension is recognized as a protected manifest
      for (const name of pack.manifestNames) {
        expect(isProtectedManifestFilename(name)).toBe(true);
      }
      for (const ext of pack.manifestExtensions) {
        expect(isProtectedManifestFilename(`sample${ext}`)).toBe(true);
      }

      // Every built-in pack resolves a simple module reference to normalized exact + dir candidates
      const prefixBases = pack.usesSrcSubdir ? ['units/u/src', 'units/u'] : ['units/u'];
      const candidates = resolveModuleCandidatesForPack(pack, 'alpha', prefixBases);
      expect(candidates).toBeDefined();
      expect(candidates!.exact).toContain(
        `${prefixBases[0]}/alpha${pack.sourceExtension}`,
      );
      expect(candidates!.dirs).toContain(`${prefixBases[0]}/alpha`);
    }

    // Rust-specific module-candidate hook semantics (raw idents, nested paths, reserved names)
    const rustPack = resolveTargetLanguagePack('rust');
    expect(rustPack.resolveModuleCandidates).toBe(resolveRustModuleCandidates);
    expect(resolveModuleCandidatesForPack(rustPack, 'pub mod r#type;', ['crates/u/src'])).toEqual({
      exact: ['crates/u/src/type.rs', 'crates/u/src/type/mod.rs'],
      dirs: ['crates/u/src/type'],
    });
    expect(resolveModuleCandidatesForPack(rustPack, 'parse::part_01', ['crates/u/src'])).toEqual({
      exact: ['crates/u/src/parse.rs', 'crates/u/src/parse/mod.rs'],
      dirs: ['crates/u/src/parse'],
    });
    expect(resolveModuleCandidatesForPack(rustPack, 'lib', ['crates/u/src'])).toBeUndefined();
    expect(resolveGenericModuleCandidates('.py', '   ', ['pkg'])).toBeUndefined();
  });

  it('supports a brand-new synthetic custom LanguagePack ("toy-lang") end-to-end across policy, wiring sanitization, and preflight without pipeline/policy edits', async () => {
    const customPacks: LanguagePackOverrides = {
      'toy-lang': {
        aliases: ['toy'],
        sourceExtension: '.toy',
        usesSrcSubdir: true,
        estimatedLinesPerStub: 3,
        manifestNames: ['Toy.toml'],
        unitRootBarrels: ['src/root.toy'],
        requiresExplicitBarrelIntegration: false,
        dropLeafWiringModules: false,
        scipIndexers: ['scip-toy'],
        defaultCommands: {
          build: 'toy build',
          test: 'toy test',
        },
      },
    };

    const toyPack = resolveTargetLanguagePack('toy', customPacks);
    expect(toyPack.id).toBe('toy-lang');
    expect(toyPack.requiresExplicitBarrelIntegration).toBe(false);
    expect(toyPack.dropLeafWiringModules).toBe(false);
    expect(toyPack.scipIndexers).toEqual(['scip-toy']);
    expect(isProtectedManifestFilename('Toy.toml', customPacks)).toBe(true);

    // 1. Policy decision is purely capability-driven
    expect(
      canSkipWideIntegration({
        zeroSpine: true,
        raceNotes: [],
        hasModuleSync: true,
        requiresExplicitBarrelIntegration: Boolean(toyPack.requiresExplicitBarrelIntegration),
      }),
    ).toBe(true);

    // 2. Module resolution + Step B leaf wiring sanitization work via generic fallback
    const sanitized = sanitizeStepBLeafWiringDelta({
      delta: {
        modules: ['math', 'parse::lexer', 'other', 'ghost'],
        exports: ['export math::add'],
        manifestDeps: { 'toy-std': '1.0' },
        manifestEntries: { feature: 'fast' },
      },
      unitTargetPath: 'packages/core',
      allowedWritePaths: [
        'packages/core/src/math.toy',
        'packages/core/src/parse/lexer.toy',
        'packages/core/src/ghost.toy',
      ],
      existingFiles: new Set([
        'packages/core/src/math.toy',
        'packages/core/src/parse/lexer.toy',
        'packages/core/src/other.toy',
      ]),
      pack: toyPack,
      taskId: 'toy-leaf-1',
    });
    expect(sanitized).toEqual({
      modules: ['math', 'parse::lexer'],
      manifestDeps: { 'toy-std': '1.0' },
      manifestEntries: { feature: 'fast' },
    });

    // 3. Flipping capability flags on the synthetic pack changes both policy and sanitizer behavior
    const globToyOverrides: LanguagePackOverrides = {
      'toy-lang': {
        ...customPacks['toy-lang']!,
        requiresExplicitBarrelIntegration: true,
        dropLeafWiringModules: true,
      },
    };
    const globToyPack = resolveTargetLanguagePack('toy-lang', globToyOverrides);
    expect(
      migrationPolicy.unit.skipWideIntegration({
        zeroSpine: true,
        raceNotes: [],
        hasModuleSync: true,
        requiresExplicitBarrelIntegration: Boolean(globToyPack.requiresExplicitBarrelIntegration),
      }),
    ).toBe(false);
    expect(
      sanitizeStepBLeafWiringDelta({
        delta: {
          modules: ['math'],
          exports: ['export * from math'],
          manifestDeps: { 'toy-std': '1.0' },
        },
        unitTargetPath: 'packages/core',
        allowedWritePaths: ['packages/core/src/math.toy'],
        existingFiles: new Set(['packages/core/src/math.toy']),
        pack: globToyPack,
      }),
    ).toEqual({ manifestDeps: { 'toy-std': '1.0' } });

    // 4. Custom resolveModuleCandidates hook on a synthetic pack is honored by sanitizeStepBLeafWiringDelta
    const customHookPack: LanguagePack = {
      ...toyPack,
      resolveModuleCandidates(rawModule, prefixBases) {
        const match = /^mod@([a-z0-9_]+)$/.exec(rawModule.trim());
        if (!match) return undefined;
        const name = match[1]!;
        return {
          exact: prefixBases.map((b) => (b ? `${b}/${name}/index.toy` : `${name}/index.toy`)),
          dirs: prefixBases.map((b) => (b ? `${b}/${name}` : name)),
        };
      },
    };
    expect(
      sanitizeStepBLeafWiringDelta({
        delta: { modules: ['mod@alpha', 'mod@missing', 'invalid'] },
        unitTargetPath: 'packages/core',
        allowedWritePaths: ['packages/core/src/alpha/index.toy', 'packages/core/src/missing/index.toy'],
        existingFiles: new Set(['packages/core/src/alpha/index.toy']),
        pack: customHookPack,
      }),
    ).toEqual({ modules: ['mod@alpha'] });

    // 5. Declarative barrel wiring works with the synthetic pack
    const root = await makeTempDir('toy-lang');
    const unitDir = join(root, 'packages/core/src');
    await mkdir(unitDir, { recursive: true });
    await applyDeclarativeWiring(
      root,
      { exports: ['pub use math::add;'] },
      { added: [], modified: [], deleted: [] },
      toyPack,
      'packages/core',
    );
    expect(await readFile(join(unitDir, 'root.toy'), 'utf-8')).toBe('pub use math::add;\n');

    // 6. Preflight resolves SCIP indexers purely from the synthetic pack's scipIndexers capability
    const sourceDir = join(root, 'source');
    const replayDir = join(root, 'replays');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(replayDir, { recursive: true });
    const spec = parseMigrationSpec({
      projectName: 'toy-preflight',
      source: { path: sourceDir, language: 'toy' },
      target: { outputPath: join(root, 'target'), language: 'toy-lang' },
      agents: { runtime: 'replay', replayDir },
      pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
      languages: customPacks,
    });
    const lookedUpBins: string[] = [];
    const report = await runPreflight(spec, {
      whichFn: async (bin) => {
        lookedUpBins.push(bin);
        return `/usr/local/bin/${bin}`;
      },
    });
    expect(report.ok).toBe(true);
    expect(lookedUpBins).toContain('scip-toy');
    expect(lookedUpBins).toContain('toy');
  });
});
