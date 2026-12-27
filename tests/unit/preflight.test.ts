import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.ts';
import { targetTools } from '../../src/preflight.ts';

function makeOracleSpec(oracle: { command: string; differentialCommand?: string }) {
  return parseConfig({
    name: 'preflight-oracle',
    source: { path: './src', languages: ['typescript'] },
    target: {
      path: './out',
      language: 'javascript',
      commands: {
        build: 'node --version',
        test: 'node --version',
        lint: false,
        format: false,
      },
      oracle,
    },
    checks: { lint: 'off', autoFormat: false },
  }, '/workspace');
}

describe('preflight targetTools oracle validation', () => {
  it('checks bare executables in oracle.command and oracle.differentialCommand', () => {
    const spec = makeOracleSpec({
      command: 'node oracle.mjs',
      differentialCommand: 'node diff-oracle.mjs',
    });
    expect(targetTools(spec)).toContain('node');
  });

  it('rejects a missing executable in oracle.command', () => {
    const spec = makeOracleSpec({
      command: 'aamf-missing-oracle-cmd-99999 --verify',
    });
    expect(() => targetTools(spec)).toThrow('Missing target tool executable: aamf-missing-oracle-cmd-99999');
  });

  it('rejects a missing executable in oracle.differentialCommand', () => {
    const spec = makeOracleSpec({
      command: 'node oracle.mjs',
      differentialCommand: 'aamf-missing-diff-oracle-99999 --compare',
    });
    expect(() => targetTools(spec)).toThrow('Missing target tool executable: aamf-missing-diff-oracle-99999');
  });

  it('allows relative executable paths built during migration', () => {
    const spec = makeOracleSpec({
      command: './target/debug/verify --suite full',
      differentialCommand: './target/debug/verify-diff --suite parity',
    });
    expect(targetTools(spec)).toEqual(['node']);
  });
});
