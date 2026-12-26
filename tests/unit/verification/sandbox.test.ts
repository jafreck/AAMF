import { describe, expect, it } from 'vitest';
import { directCommand } from '../../../src/verification/sandbox.ts';

describe('sandbox directCommand parser', () => {
  it('parses simple commands without invoking a shell', () => {
    expect(directCommand('cargo test --workspace')).toEqual({
      command: 'cargo',
      args: ['test', '--workspace'],
    });
    expect(directCommand('pytest "tests/unit"')).toEqual({
      command: 'pytest',
      args: ['tests/unit'],
    });
  });

  it('falls back to shell for pipelines, env vars, or shell builtins', () => {
    expect(directCommand('cmake -S . -B build && cmake --build build')).toBeUndefined();
    expect(directCommand('echo hello')).toBeUndefined();
    expect(directCommand('node $AAMF_SOURCE_PATH/oracle.mjs')).toBeUndefined();
  });
});
