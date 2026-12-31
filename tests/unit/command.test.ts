import { describe, expect, it } from 'vitest';
import { directCommand, isShellBuiltin, splitCommandLine } from '../../src/command.ts';

describe('command line parsing primitives', () => {
  it('recognizes POSIX and Windows shell builtins case-insensitively', () => {
    expect(isShellBuiltin('echo')).toBe(true);
    expect(isShellBuiltin('ECHO')).toBe(true);
    expect(isShellBuiltin('cd')).toBe(true);
    expect(isShellBuiltin('export')).toBe(true);
    expect(isShellBuiltin('setlocal')).toBe(true);
    expect(isShellBuiltin('cargo')).toBe(false);
    expect(isShellBuiltin('node')).toBe(false);
  });

  it('splits POSIX command lines with single quotes, double quotes, adjacent segments, and escapes', () => {
    expect(splitCommandLine('')).toEqual([]);
    expect(splitCommandLine('   \t\n  ')).toEqual([]);
    expect(splitCommandLine('clang++ -O2 main.cc -o main')).toEqual(['clang++', '-O2', 'main.cc', '-o', 'main']);
    expect(splitCommandLine('clang++ -DFOO="hello world" -DBAR=\'a b\' c\\ d')).toEqual([
      'clang++',
      '-DFOO=hello world',
      '-DBAR=a b',
      'c d',
    ]);
    expect(splitCommandLine('clang -DSTR="a\\"b" -DPATH=\'a\\b\' "" \'\'')).toEqual([
      'clang',
      '-DSTR=a"b',
      '-DPATH=a\\b',
      '',
      '',
    ]);
    expect(splitCommandLine('tool arg\\')).toEqual(['tool', 'arg\\']);
  });

  it('detects directly executable commands without a shell and rejects shell constructs', () => {
    expect(directCommand('cargo test --workspace')).toEqual({
      command: 'cargo',
      args: ['test', '--workspace'],
    });
    expect(directCommand('  pytest\t"tests/unit"  ')).toEqual({
      command: 'pytest',
      args: ['tests/unit'],
    });
    expect(directCommand('tool ""')).toEqual({
      command: 'tool',
      args: [''],
    });
    expect(directCommand('Rscript -e "testthat::test_dir(\'tests/testthat\')"')).toEqual({
      command: 'Rscript',
      args: ['-e', "testthat::test_dir('tests/testthat')"],
    });

    expect(directCommand('')).toBeUndefined();
    expect(directCommand('   ')).toBeUndefined();
    expect(directCommand('"" arg')).toBeUndefined();
    expect(directCommand('tool "unclosed')).toBeUndefined();
    expect(directCommand('tool "a"b')).toBeUndefined();
    expect(directCommand('tool a"b"')).toBeUndefined();
    expect(directCommand("tool 'single'")).toBeUndefined();
    expect(directCommand('tool.cmd arg')).toBeUndefined();
    expect(directCommand('tool.BAT arg')).toBeUndefined();
    expect(directCommand('echo hello')).toBeUndefined();
    expect(directCommand('FOO=1 node app.js')).toBeUndefined();
    expect(directCommand('cmd1 && cmd2')).toBeUndefined();
    expect(directCommand('cmd1 | cmd2')).toBeUndefined();
    expect(directCommand('node $HOME/app.js')).toBeUndefined();
    expect(directCommand('echo !VAR!')).toBeUndefined();
    expect(directCommand('ls *.ts')).toBeUndefined();
    expect(directCommand('cat path\\ with\\ space')).toBeUndefined();
  });
});
