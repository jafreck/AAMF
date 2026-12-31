import { describe, expect, it } from 'vitest';
import { directCommand, isShellBuiltin } from '../../src/command.ts';

describe('command parsing helpers', () => {
  it('identifies POSIX and Windows shell builtins case-insensitively', () => {
    expect(isShellBuiltin('echo')).toBe(true);
    expect(isShellBuiltin('ECHO')).toBe(true);
    expect(isShellBuiltin('export')).toBe(true);
    expect(isShellBuiltin('setlocal')).toBe(true);
    expect(isShellBuiltin('cargo')).toBe(false);
  });

  it('parses direct executable invocations and rejects shell metacharacters, quotes, and builtins', () => {
    expect(directCommand('cargo test --workspace')).toEqual({
      command: 'cargo',
      args: ['test', '--workspace'],
    });
    expect(directCommand('pytest "tests/unit"')).toEqual({
      command: 'pytest',
      args: ['tests/unit'],
    });
    expect(directCommand('   ')).toBeUndefined();
    expect(directCommand('pytest "unterminated')).toBeUndefined();
    expect(directCommand('pytest "foo"bar')).toBeUndefined();
    expect(directCommand('pytest foo"bar"')).toBeUndefined();
    expect(directCommand('run.cmd arg')).toBeUndefined();
    expect(directCommand('run.BAT arg')).toBeUndefined();
    expect(directCommand('cmake -S . -B build && cmake --build build')).toBeUndefined();
    expect(directCommand('echo hello')).toBeUndefined();
    expect(directCommand('node $RAA_SOURCE_PATH/oracle.mjs')).toBeUndefined();
    expect(directCommand('NODE_ENV=test npm test')).toBeUndefined();
    expect(directCommand('ls *.ts')).toBeUndefined();
    expect(directCommand('ls file?.ts')).toBeUndefined();
    expect(directCommand('ls [a-z].ts')).toBeUndefined();
    expect(directCommand('ls ~/docs')).toBeUndefined();
    expect(directCommand('cargo test # comment')).toBeUndefined();
    expect(directCommand('(cargo test)')).toBeUndefined();
    expect(directCommand('cp {a,b} dest')).toBeUndefined();
    expect(directCommand('cat path\\ with\\ space')).toBeUndefined();
    expect(directCommand('echo "escaped\\nchar"')).toBeUndefined();
  });
});
