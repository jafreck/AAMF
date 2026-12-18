import { describe, it, expect } from 'vitest';
import {
  isShellSafePackageName,
  readUnitManifestPackageName,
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

const manifestName = (language: string, file: string) => (content: string) =>
  readUnitManifestPackageName(resolveTargetLanguagePack(language), createMemoryReader({ [file]: content }));
const parseCargoPackageName = manifestName('rust', 'Cargo.toml');
const parsePackageJsonName = manifestName('typescript', 'package.json');
const parsePyprojectPackageName = manifestName('python', 'pyproject.toml');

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

describe('parseCargoPackageName', async () => {
  it('parses double-quoted and single-quoted [package].name with optional inline comments and CRLF', async () => {
    expect(await parseCargoPackageName('[package]\nname = "sqlite-core"\nversion = "0.1.0"\n')).toBe('sqlite-core');
    expect(await parseCargoPackageName('[package] # crate header\r\nname = \'core_pkg\' # inline comment\r\n')).toBe('core_pkg');
  });

  it('ignores [lib], [[bin]], [workspace.package], [package.metadata], and [dependencies] name entries', async () => {
    const libBeforePackage = `
[lib]
name = "sqlite_core"

[package]
name = "core"
version = "0.1.0"
`;
    expect(await parseCargoPackageName(libBeforePackage)).toBe('core');

    const libAfterPackage = `
[package]
name = "core"
version = "0.1.0"

[lib]
name = "sqlite_core"

[[bin]]
name = "sqlite-cli"
`;
    expect(await parseCargoPackageName(libAfterPackage)).toBe('core');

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
    expect(await parseCargoPackageName(noPackageName)).toBeUndefined();
  });

  it('ignores section headers and spoofed names inside multi-line TOML basic and literal strings', async () => {
    const wipInBasicDescription = `
[package]
description = """
[WIP] work in progress with escaped \\"""
"""
name = "real-pkg"
`;
    expect(await parseCargoPackageName(wipInBasicDescription)).toBe('real-pkg');

    const wipInLiteralDescription = `
[package]
description = '''
[WIP] literal description
'''
name = "real-pkg"
`;
    expect(await parseCargoPackageName(wipInLiteralDescription)).toBe('real-pkg');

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
    expect(await parseCargoPackageName(spoofedBasicInEarlierTable)).toBe('real-pkg');

    const spoofedLiteralInEarlierTable = `
[workspace.metadata]
notes = '''
[package]
name = "spoofed"
'''

[package]
name = "real-pkg"
`;
    expect(await parseCargoPackageName(spoofedLiteralInEarlierTable)).toBe('real-pkg');

    const singleLineQuotesAndComments = `
[package]
note1 = "'''"
note2 = '"""'
note3 = "escaped \\"\\"\\"" # """ comment
note4 = """inline""" # ''' comment
name = "real-pkg"
`;
    expect(await parseCargoPackageName(singleLineQuotesAndComments)).toBe('real-pkg');

    const extraTrailingQuotes = `
[package]
note1 = """
ends with five quotes"""""
note2 = '''
ends with five single quotes'''''
name = "real-pkg"
`;
    expect(await parseCargoPackageName(extraTrailingQuotes)).toBe('real-pkg');
  });

  it('reads quoted, dotted, and spaced TOML keys structurally', async () => {
    expect(await parseCargoPackageName('[package]\n"name" = "quoted"\n')).toBe('quoted');
    expect(await parseCargoPackageName('package.name = "dotted"\n')).toBe('dotted');
    expect(await parseCargoPackageName('[ package ]\nname = "spaced"\n')).toBe('spaced');
    expect(await parsePyprojectPackageName('project = { name = "inline-py" }\n')).toBe('inline-py');
  });

  it('rejects invalid or shell-unsafe Cargo package names', async () => {
    expect(await parseCargoPackageName('[package]\nname = "123-starts-with-digit"\n')).toBeUndefined();
    expect(await parseCargoPackageName('[package]\nname = "bad; rm -rf /"\n')).toBeUndefined();
    expect(await parseCargoPackageName('[package]\nname = "bad$(whoami)"\n')).toBeUndefined();
    expect(await parseCargoPackageName('[package]\nname = "has spaces"\n')).toBeUndefined();
    expect(await parseCargoPackageName('[package]\nname = "escaped\\"quote"\n')).toBeUndefined();
  });
});

describe('parsePackageJsonName', async () => {
  it('parses scoped and unscoped package names and rejects invalid JSON or unsafe names', async () => {
    expect(await parsePackageJsonName('{"name": "@proj/core", "version": "1.0.0"}')).toBe('@proj/core');
    expect(await parsePackageJsonName('{"name": "my-pkg"}')).toBe('my-pkg');
    expect(await parsePackageJsonName('{invalid json')).toBeUndefined();
    expect(await parsePackageJsonName('["not-an-object"]')).toBeUndefined();
    expect(await parsePackageJsonName('{"name": "bad; echo pwn"}')).toBeUndefined();
    expect(await parsePackageJsonName('{"version": "1.0.0"}')).toBeUndefined();
  });

  it('rejects CLI-flag-like names and dot path segments', async () => {
    for (const unsafe of ['--ignore-scripts', '-w', '.', '..', 'foo..bar', '@../pkg', '@scope/..', '@scope/-flag']) {
      expect(await parsePackageJsonName(JSON.stringify({ name: unsafe }))).toBeUndefined();
    }
  });
});

describe('parsePyprojectPackageName', async () => {
  it('parses PEP 621 [project].name and ignores other TOML tables and multiline strings', async () => {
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
    expect(await parsePyprojectPackageName(content)).toBe('sqlite-core');
    expect(await parsePyprojectPackageName('[project]\nname = "zope.interface"\n')).toBe('zope.interface');
    expect(await parsePyprojectPackageName('[project]\nname = "a"\n')).toBe('a');
  });

  it('rejects invalid or shell-unsafe Python package names', async () => {
    for (const unsafe of ['-flag', '.hidden', 'foo..bar', 'bad; rm -rf /', 'trailing-']) {
      expect(await parsePyprojectPackageName(`[project]\nname = "${unsafe}"\n`)).toBeUndefined();
    }
  });
});

describe('readUnitManifestPackageName', () => {
  it('reads package names through each pack manifest format, including aliases', async () => {
    expect(await readUnitManifestPackageName(resolveTargetLanguagePack('rs'), createMemoryReader({
      'Cargo.toml': '[package]\nname = "demo-rs"\n',
    }))).toBe('demo-rs');
    expect(await readUnitManifestPackageName(resolveTargetLanguagePack('ts'), createMemoryReader({
      'package.json': '{"name":"@demo/ts"}',
    }))).toBe('@demo/ts');
    expect(await readUnitManifestPackageName(resolveTargetLanguagePack('js'), createMemoryReader({
      'package.json': '{"name":"demo-js"}',
    }))).toBe('demo-js');
    expect(await readUnitManifestPackageName(resolveTargetLanguagePack('py'), createMemoryReader({
      'pyproject.toml': '[project]\nname = "demo-py"\n',
    }))).toBe('demo-py');
    expect(await readUnitManifestPackageName(resolveTargetLanguagePack('rs'), createMemoryReader({}))).toBeUndefined();
  });

  it('resolves nothing for packs without package-name manifests', async () => {
    const customPacks: LanguagePackOverrides = {
      nim: { sourceExtension: '.nim', manifestNames: ['project.nimble'] },
    };
    const reader = createMemoryReader({ 'go.mod': 'module example.com/demo\n', 'project.nimble': 'name = "x"' });
    expect(await readUnitManifestPackageName(resolveTargetLanguagePack('go'), reader)).toBeUndefined();
    expect(await readUnitManifestPackageName(resolveTargetLanguagePack('nim', customPacks), reader)).toBeUndefined();
    expect(await readUnitManifestPackageName(resolveTargetLanguagePack('unknown-lang'), reader)).toBeUndefined();
  });
});
