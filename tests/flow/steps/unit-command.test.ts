import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  parseCargoPackageName,
  parsePackageJsonName,
  resolveUnitCommandTemplate,
  resolveUnitPackageName,
} from '../../../src/flow/steps/unit-command.js';

describe('parseCargoPackageName', () => {
  it('parses double-quoted and single-quoted [package].name with optional inline comments and CRLF', () => {
    expect(parseCargoPackageName('[package]\nname = "sqlite-core"\nversion = "0.1.0"\n')).toBe('sqlite-core');
    expect(parseCargoPackageName('[package] # crate header\r\nname = \'core_pkg\' # inline comment\r\n')).toBe('core_pkg');
  });

  it('ignores [lib], [[bin]], [workspace.package], [package.metadata], and [dependencies] name entries', () => {
    const libBeforePackage = `
[lib]
name = "sqlite_core"

[package]
name = "core"
version = "0.1.0"
`;
    expect(parseCargoPackageName(libBeforePackage)).toBe('core');

    const libAfterPackage = `
[package]
name = "core"
version = "0.1.0"

[lib]
name = "sqlite_core"

[[bin]]
name = "sqlite-cli"
`;
    expect(parseCargoPackageName(libAfterPackage)).toBe('core');

    const noPackageName = `
[workspace.package]
name = "workspace-pkg"

[package]
version = "0.1.0"

[package.metadata]
name = "meta-name"

[package.metadata.foo]
name = "nested-meta"

[lib]
name = "sqlite_core"

[[bin]]
name = "my-bin"

[dependencies]
name = "dep-name"
`;
    expect(parseCargoPackageName(noPackageName)).toBeUndefined();
  });

  it('ignores section headers and spoofed names inside multi-line TOML basic and literal strings', () => {
    const wipInBasicDescription = `
[package]
description = """
[WIP] work in progress with escaped \\"""
"""
name = "real-pkg"
`;
    expect(parseCargoPackageName(wipInBasicDescription)).toBe('real-pkg');

    const wipInLiteralDescription = `
[package]
description = '''
[WIP] literal description
'''
name = "real-pkg"
`;
    expect(parseCargoPackageName(wipInLiteralDescription)).toBe('real-pkg');

    const spoofedBasicInEarlierTable = `
[workspace.metadata]
notes = """
still inside \\"""
[package]
name = "spoofed"
"""

[package]
name = "real-pkg"
`;
    expect(parseCargoPackageName(spoofedBasicInEarlierTable)).toBe('real-pkg');

    const spoofedLiteralInEarlierTable = `
[workspace.metadata]
notes = '''
[package]
name = "spoofed"
'''

[package]
name = "real-pkg"
`;
    expect(parseCargoPackageName(spoofedLiteralInEarlierTable)).toBe('real-pkg');

    const singleLineQuotesAndComments = `
[package]
note1 = "'''"
note2 = '"""'
note3 = "escaped \\"\\"\\"" # """ comment
note4 = """inline""" # ''' comment
name = "real-pkg"
`;
    expect(parseCargoPackageName(singleLineQuotesAndComments)).toBe('real-pkg');
  });

  it('rejects invalid or shell-unsafe Cargo package names', () => {
    expect(parseCargoPackageName('[package]\nname = "123-starts-with-digit"\n')).toBeUndefined();
    expect(parseCargoPackageName('[package]\nname = "bad; rm -rf /"\n')).toBeUndefined();
    expect(parseCargoPackageName('[package]\nname = "bad$(whoami)"\n')).toBeUndefined();
    expect(parseCargoPackageName('[package]\nname = "has spaces"\n')).toBeUndefined();
    expect(parseCargoPackageName('[package]\nname = "escaped\\"quote"\n')).toBeUndefined();
  });
});

describe('parsePackageJsonName', () => {
  it('parses scoped and unscoped package names and rejects invalid JSON or unsafe names', () => {
    expect(parsePackageJsonName('{"name": "@proj/core", "version": "1.0.0"}')).toBe('@proj/core');
    expect(parsePackageJsonName('{"name": "my-pkg"}')).toBe('my-pkg');
    expect(parsePackageJsonName('{invalid json')).toBeUndefined();
    expect(parsePackageJsonName('["not-an-object"]')).toBeUndefined();
    expect(parsePackageJsonName('{"name": "bad; echo pwn"}')).toBeUndefined();
    expect(parsePackageJsonName('{"version": "1.0.0"}')).toBeUndefined();
  });

  it('rejects CLI-flag-like names and dot path segments', () => {
    for (const unsafe of ['--ignore-scripts', '-w', '.', '..', '@../pkg', '@scope/..', '@scope/-flag']) {
      expect(parsePackageJsonName(JSON.stringify({ name: unsafe }))).toBeUndefined();
    }
  });
});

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

  it('falls back to unitId when Cargo.toml is missing', async () => {
    const cmd = await resolveUnitCommandTemplate('cargo build -p {unit}', {
      targetRoot: tempDir,
      unitId: 'sqlite-core',
      unitTargetPath: 'crates/core',
      targetLanguage: 'rust',
    });
    expect(cmd).toBe('cargo build -p sqlite-core');
  });

  it('supports Rust language aliases such as "rs"', async () => {
    const crateDir = join(tempDir, 'crates', 'engine');
    await mkdir(crateDir, { recursive: true });
    await writeFile(
      join(crateDir, 'Cargo.toml'),
      '[package]\nname = "engine"\nversion = "0.1.0"\n',
      'utf-8',
    );

    const cmd = await resolveUnitCommandTemplate('cargo test -p {unit}', {
      targetRoot: tempDir,
      unitId: 'sqlite-engine',
      unitTargetPath: 'crates/engine',
      targetLanguage: 'rs',
    });
    expect(cmd).toBe('cargo test -p engine');
  });

  it('resolves TypeScript package.json scoped package name', async () => {
    const pkgDir = join(tempDir, 'packages', 'core');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name: '@proj/core', version: '0.1.0' }),
      'utf-8',
    );

    const cmd = await resolveUnitCommandTemplate('npm test --workspace {unit}', {
      targetRoot: tempDir,
      unitId: 'proj-core',
      unitTargetPath: 'packages/core',
      targetLanguage: 'typescript',
    });
    expect(cmd).toBe('npm test --workspace @proj/core');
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

  it('rejects absolute root-slash paths even when targetRoot has a root manifest', async () => {
    await writeFile(
      join(tempDir, 'Cargo.toml'),
      '[package]\nname = "root-pkg"\nversion = "0.1.0"\n',
      'utf-8',
    );

    for (const absPath of ['/', '///', '\\']) {
      expect(await resolveUnitPackageName({
        targetRoot: tempDir,
        unitId: 'sqlite-core',
        unitTargetPath: absPath,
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
});
