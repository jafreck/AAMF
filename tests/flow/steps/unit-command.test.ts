import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  resolveUnitCommandTemplate,
  resolveUnitPackageName,
  resolveUnitPackageNameWithResolver,
} from '../../../src/flow/steps/unit-command.js';
import type { LanguagePackOverrides } from '../../../src/languages/index.js';

describe('resolveUnitCommandTemplate & resolveUnitPackageName', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-unit-cmd-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('resolves {unit} from pre-scaffolded Cargo.toml [package].name even when [lib].name differs', async () => {
    const crateDir = join(tempDir, 'crates', 'core');
    await mkdir(crateDir, { recursive: true });
    await writeFile(
      join(crateDir, 'Cargo.toml'),
      `[package]
name = "core"
version = "0.1.0"
edition.workspace = true

[lib]
name = "sqlite_core"
`,
      'utf-8',
    );

    const cmd = await resolveUnitCommandTemplate('cargo build -p {unit}', {
      targetRoot: tempDir,
      unitId: 'sqlite-core',
      unitTargetPath: 'crates/core',
      targetLanguage: 'rust',
    });
    expect(cmd).toBe('cargo build -p core');
  });

  it('resolves single root crate at "." and "./"', async () => {
    await writeFile(
      join(tempDir, 'Cargo.toml'),
      '[package]\nname = "my-app"\nversion = "0.1.0"\n',
      'utf-8',
    );

    for (const unitTargetPath of ['.', './']) {
      const cmd = await resolveUnitCommandTemplate('cargo build -p {unit}', {
        targetRoot: tempDir,
        unitId: 'main',
        unitTargetPath,
        targetLanguage: 'rust',
      });
      expect(cmd).toBe('cargo build -p my-app');
    }
  });

  it('falls back to unitId when manifest is missing or unitTargetPath is omitted', async () => {
    const cmd = await resolveUnitCommandTemplate('cargo build -p {unit}', {
      targetRoot: tempDir,
      unitId: 'sqlite-core',
      unitTargetPath: 'crates/core',
      targetLanguage: 'rust',
    });
    expect(cmd).toBe('cargo build -p sqlite-core');

    expect(await resolveUnitPackageName({
      targetRoot: tempDir,
      unitId: 'sqlite-core',
      targetLanguage: 'rust',
    })).toBe('sqlite-core');
  });

  it('supports Rust, TypeScript, JavaScript, and Python packs and aliases', async () => {
    const crateDir = join(tempDir, 'crates', 'engine');
    await mkdir(crateDir, { recursive: true });
    await writeFile(join(crateDir, 'Cargo.toml'), '[package]\nname = "engine"\n', 'utf-8');
    expect(await resolveUnitCommandTemplate('cargo test -p {unit}', {
      targetRoot: tempDir,
      unitId: 'sqlite-engine',
      unitTargetPath: 'crates/engine',
      targetLanguage: 'rs',
    })).toBe('cargo test -p engine');

    const tsDir = join(tempDir, 'packages', 'core');
    await mkdir(tsDir, { recursive: true });
    await writeFile(join(tsDir, 'package.json'), JSON.stringify({ name: '@proj/core' }), 'utf-8');
    expect(await resolveUnitCommandTemplate('npm test --workspace {unit}', {
      targetRoot: tempDir,
      unitId: 'proj-core',
      unitTargetPath: 'packages/core',
      targetLanguage: 'typescript',
    })).toBe('npm test --workspace @proj/core');

    const jsDir = join(tempDir, 'packages', 'util');
    await mkdir(jsDir, { recursive: true });
    await writeFile(join(jsDir, 'package.json'), JSON.stringify({ name: 'proj-util' }), 'utf-8');
    expect(await resolveUnitCommandTemplate('npm test --workspace {unit}', {
      targetRoot: tempDir,
      unitId: 'util-unit',
      unitTargetPath: 'packages/util',
      targetLanguage: 'js',
    })).toBe('npm test --workspace proj-util');

    const pyDir = join(tempDir, 'services', 'worker');
    await mkdir(pyDir, { recursive: true });
    await writeFile(join(pyDir, 'pyproject.toml'), '[project]\nname = "worker-pkg"\n', 'utf-8');
    expect(await resolveUnitCommandTemplate('pytest --pyargs {unit}', {
      targetRoot: tempDir,
      unitId: 'worker',
      unitTargetPath: 'services/worker',
      targetLanguage: 'py',
    })).toBe('pytest --pyargs worker-pkg');
  });

  it('falls back cleanly to unitId for custom language packs and unknown languages', async () => {
    const unitDir = join(tempDir, 'packages', 'core');
    await mkdir(unitDir, { recursive: true });
    await writeFile(join(unitDir, 'Cargo.toml'), '[package]\nname = "ignored"\n', 'utf-8');
    await writeFile(join(unitDir, 'package.json'), JSON.stringify({ name: 'ignored' }), 'utf-8');

    const customPacks: LanguagePackOverrides = {
      nim: {
        aliases: ['nimlang'],
        sourceExtension: '.nim',
        manifestNames: ['project.nimble'],
      },
    };

    expect(await resolveUnitCommandTemplate('nimble test {unit}', {
      targetRoot: tempDir,
      unitId: 'nim-core',
      unitTargetPath: 'packages/core',
      targetLanguage: 'nimlang',
      customPacks,
    })).toBe('nimble test nim-core');

    expect(await resolveUnitCommandTemplate('custom-build {unit}', {
      targetRoot: tempDir,
      unitId: 'mystery-core',
      unitTargetPath: 'packages/core',
      targetLanguage: 'brainfuck',
    })).toBe('custom-build mystery-core');
  });

  it('expands both {unit} and {unitPath} in the same template', async () => {
    const crateDir = join(tempDir, 'crates', 'core');
    await mkdir(crateDir, { recursive: true });
    await writeFile(
      join(crateDir, 'Cargo.toml'),
      '[package]\nname = "core"\nversion = "0.1.0"\n',
      'utf-8',
    );

    const cmd = await resolveUnitCommandTemplate('cargo check -p {unit} --manifest-path {unitPath}/Cargo.toml', {
      targetRoot: tempDir,
      unitId: 'sqlite-core',
      unitTargetPath: 'crates/core',
      targetLanguage: 'rust',
    });
    expect(cmd).toBe('cargo check -p core --manifest-path crates/core/Cargo.toml');
  });

  it('safely falls back to unitId when unitTargetPath escapes targetRoot', async () => {
    const outsideDir = await mkdtemp(join(tmpdir(), 'aamf-unit-outside-'));
    try {
      await writeFile(
        join(outsideDir, 'Cargo.toml'),
        '[package]\nname = "escaped-pkg"\nversion = "0.1.0"\n',
        'utf-8',
      );

      expect(await resolveUnitPackageName({
        targetRoot: tempDir,
        unitId: 'sqlite-core',
        unitTargetPath: '../outside',
        targetLanguage: 'rust',
      })).toBe('sqlite-core');

      expect(await resolveUnitPackageName({
        targetRoot: tempDir,
        unitId: 'sqlite-core',
        unitTargetPath: outsideDir,
        targetLanguage: 'rust',
      })).toBe('sqlite-core');
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('rejects absolute root-slash and NUL unitTargetPath values even when targetRoot has a root manifest', async () => {
    await writeFile(
      join(tempDir, 'Cargo.toml'),
      '[package]\nname = "root-pkg"\nversion = "0.1.0"\n',
      'utf-8',
    );

    for (const badPath of ['/', '///', '\\', 'crates/\0core']) {
      expect(await resolveUnitPackageName({
        targetRoot: tempDir,
        unitId: 'sqlite-core',
        unitTargetPath: badPath,
        targetLanguage: 'rust',
      })).toBe('sqlite-core');
    }
  });

  it('rejects symlinked unit directories and symlinked manifests pointing outside targetRoot', async () => {
    const outsideDir = await mkdtemp(join(tmpdir(), 'aamf-unit-symlink-outside-'));
    try {
      const outsideCargo = join(outsideDir, 'Cargo.toml');
      const outsidePkg = join(outsideDir, 'package.json');
      await writeFile(outsideCargo, '[package]\nname = "escaped-cargo"\nversion = "0.1.0"\n', 'utf-8');
      await writeFile(outsidePkg, JSON.stringify({ name: 'escaped-pkg', version: '1.0.0' }), 'utf-8');

      await mkdir(join(tempDir, 'crates'), { recursive: true });
      await symlink(outsideDir, join(tempDir, 'crates', 'linked-unit'));

      const cargoLinkDir = join(tempDir, 'crates', 'linked-cargo');
      await mkdir(cargoLinkDir, { recursive: true });
      await symlink(outsideCargo, join(cargoLinkDir, 'Cargo.toml'));

      const pkgLinkDir = join(tempDir, 'packages', 'linked-pkg');
      await mkdir(pkgLinkDir, { recursive: true });
      await symlink(outsidePkg, join(pkgLinkDir, 'package.json'));

      expect(await resolveUnitPackageName({
        targetRoot: tempDir,
        unitId: 'unit-dir-link',
        unitTargetPath: 'crates/linked-unit',
        targetLanguage: 'rust',
      })).toBe('unit-dir-link');

      expect(await resolveUnitPackageName({
        targetRoot: tempDir,
        unitId: 'unit-cargo-link',
        unitTargetPath: 'crates/linked-cargo',
        targetLanguage: 'rust',
      })).toBe('unit-cargo-link');

      expect(await resolveUnitPackageName({
        targetRoot: tempDir,
        unitId: 'unit-pkg-link',
        unitTargetPath: 'packages/linked-pkg',
        targetLanguage: 'typescript',
      })).toBe('unit-pkg-link');
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('enforces shell-safety and reader path-containment generically for any pack resolver', async () => {
    const unitDir = join(tempDir, 'crates', 'core');
    await mkdir(unitDir, { recursive: true });
    await writeFile(join(tempDir, 'root-secret.txt'), 'secret-pkg', 'utf-8');

    const unsafeCandidates = [
      '--flag',
      '-w',
      '.',
      '..',
      'foo..bar',
      '@../pkg',
      '@scope/..',
      '@scope/-flag',
      'bad; rm -rf /',
      'bad$(whoami)',
      'has spaces',
      'bad\0nul',
    ];
    for (const candidate of unsafeCandidates) {
      expect(await resolveUnitPackageNameWithResolver(
        async () => candidate,
        {
          targetRoot: tempDir,
          unitId: 'safe-fallback',
          unitTargetPath: 'crates/core',
          targetLanguage: 'custom',
        },
      )).toBe('safe-fallback');
    }

    // Reader rejects traversal, absolute, empty, dot, and NUL relative paths
    const blockedPaths = [
      '',
      '.',
      '..',
      '../../root-secret.txt',
      join(tempDir, 'root-secret.txt'),
      '/etc/passwd',
      'bad\0path',
    ];
    for (const relPath of blockedPaths) {
      expect(await resolveUnitPackageNameWithResolver(
        async (reader) => reader.readUnitFile(relPath),
        {
          targetRoot: tempDir,
          unitId: 'safe-fallback',
          unitTargetPath: 'crates/core',
          targetLanguage: 'custom',
        },
      )).toBe('safe-fallback');
    }

    // Valid manifest inside unitDir with a shell-safe name succeeds
    await writeFile(join(unitDir, 'custom.manifest'), 'valid-pkg', 'utf-8');
    expect(await resolveUnitPackageNameWithResolver(
      async (reader) => (await reader.readUnitFile('custom.manifest'))?.trim(),
      {
        targetRoot: tempDir,
        unitId: 'safe-fallback',
        unitTargetPath: 'crates/core',
        targetLanguage: 'custom',
      },
    )).toBe('valid-pkg');
  });
});
