import { describe, it, expect } from 'vitest';
import {
  isShellSafePackageName,
  parseCargoPackageName,
  parsePackageJsonName,
  parsePyprojectPackageName,
  resolveTargetLanguagePack,
  type LanguagePackOverrides,
  type UnitManifestReader,
} from '../../src/languages/index.js';

function createMemoryReader(files: Record<string, string>): UnitManifestReader {
  return {
    async readUnitFile(relativePath: string): Promise<string | undefined> {
      return files[relativePath];
    },
  };
}

describe('isShellSafePackageName', () => {
  it('accepts valid unscoped and scoped package names', () => {
    for (const valid of [
      'core',
      'sqlite-core',
      'core_pkg',
      '_private',
      '123pkg',
      'foo.bar',
      '@proj/core',
      '@my.org/my-pkg_v2.1',
    ]) {
      expect(isShellSafePackageName(valid)).toBe(true);
    }
  });

  it('rejects empty, flag-like, traversal, whitespace, NUL, and shell-metacharacter names', () => {
    for (const unsafe of [
      '',
      ' ',
      '-w',
      '--ignore-scripts',
      '.',
      '..',
      '../outside',
      'foo..bar',
      '@../pkg',
      '@scope/..',
      '@scope/-flag',
      '@scope/.hidden',
      'unscoped/slash',
      'has spaces',
      'bad; rm -rf /',
      'bad$(whoami)',
      'bad`id`',
      'bad|cat',
      'bad\0nul',
      'bad\nnewline',
    ]) {
      expect(isShellSafePackageName(unsafe)).toBe(false);
    }
  });
});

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

    const extraTrailingQuotes = `
[package]
note1 = """
ends with five quotes"""""
note2 = '''
ends with five single quotes'''''
name = "real-pkg"
`;
    expect(parseCargoPackageName(extraTrailingQuotes)).toBe('real-pkg');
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
    for (const unsafe of ['--ignore-scripts', '-w', '.', '..', 'foo..bar', '@../pkg', '@scope/..', '@scope/-flag']) {
      expect(parsePackageJsonName(JSON.stringify({ name: unsafe }))).toBeUndefined();
    }
  });
});

describe('parsePyprojectPackageName', () => {
  it('parses PEP 621 [project].name and ignores other TOML tables and multiline strings', () => {
    const content = `
[build-system]
requires = ["setuptools>=68"]

[tool.poetry]
name = "ignored-poetry-name"

[project]
description = """
[project]
name = "spoofed"
"""
name = "sqlite-core"
version = "0.1.0"

[project.urls]
name = "ignored-url-name"
`;
    expect(parsePyprojectPackageName(content)).toBe('sqlite-core');
    expect(parsePyprojectPackageName('[project]\nname = "zope.interface"\n')).toBe('zope.interface');
    expect(parsePyprojectPackageName('[project]\nname = "a"\n')).toBe('a');
  });

  it('rejects invalid or shell-unsafe Python package names', () => {
    for (const unsafe of ['-flag', '.hidden', 'foo..bar', 'bad; rm -rf /', 'trailing-']) {
      expect(parsePyprojectPackageName(`[project]\nname = "${unsafe}"\n`)).toBeUndefined();
    }
  });
});

describe('LanguagePack resolveUnitPackageName wiring', () => {
  it('wires built-in resolvers for rust, typescript, javascript, and python (including aliases)', async () => {
    const rustPack = resolveTargetLanguagePack('rs');
    expect(rustPack.resolveUnitPackageName).toBeDefined();
    expect(await rustPack.resolveUnitPackageName!(createMemoryReader({
      'Cargo.toml': '[package]\nname = "demo-rs"\n',
    }))).toBe('demo-rs');
    expect(await rustPack.resolveUnitPackageName!(createMemoryReader({}))).toBeUndefined();

    const tsPack = resolveTargetLanguagePack('ts');
    expect(tsPack.resolveUnitPackageName).toBeDefined();
    expect(await tsPack.resolveUnitPackageName!(createMemoryReader({
      'package.json': '{"name":"@demo/ts"}',
    }))).toBe('@demo/ts');

    const jsPack = resolveTargetLanguagePack('js');
    expect(jsPack.resolveUnitPackageName).toBeDefined();
    expect(await jsPack.resolveUnitPackageName!(createMemoryReader({
      'package.json': '{"name":"demo-js"}',
    }))).toBe('demo-js');
    expect(await jsPack.resolveUnitPackageName!(createMemoryReader({}))).toBeUndefined();

    const pyPack = resolveTargetLanguagePack('py');
    expect(pyPack.resolveUnitPackageName).toBeDefined();
    expect(await pyPack.resolveUnitPackageName!(createMemoryReader({
      'pyproject.toml': '[project]\nname = "demo-py"\n',
    }))).toBe('demo-py');
    expect(await pyPack.resolveUnitPackageName!(createMemoryReader({}))).toBeUndefined();
  });

  it('leaves resolveUnitPackageName undefined for packs without manifest package-name resolvers', () => {
    const customPacks: LanguagePackOverrides = {
      nim: { sourceExtension: '.nim', manifestNames: ['project.nimble'] },
    };
    expect(resolveTargetLanguagePack('go').resolveUnitPackageName).toBeUndefined();
    expect(resolveTargetLanguagePack('nim', customPacks).resolveUnitPackageName).toBeUndefined();
    expect(resolveTargetLanguagePack('unknown-lang').resolveUnitPackageName).toBeUndefined();
  });
});
