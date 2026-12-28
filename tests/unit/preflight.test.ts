import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.ts';
import { targetTools } from '../../src/preflight.ts';

function makeOracleSpec(oracle: { command: string }) {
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
  it('checks bare executables in oracle.command', () => {
    const spec = makeOracleSpec({
      command: 'node oracle.mjs',
    });
    expect(targetTools(spec)).toContain('node');
  });

  it('rejects a missing executable in oracle.command', () => {
    const spec = makeOracleSpec({
      command: 'raa-missing-oracle-cmd-99999 --verify',
    });
    expect(() => targetTools(spec)).toThrow('Missing target tool executable: raa-missing-oracle-cmd-99999');
  });

  it('allows relative executable paths built during migration', () => {
    const spec = makeOracleSpec({
      command: './target/debug/verify --suite full',
    });
    expect(targetTools(spec)).toEqual(['node']);
  });

  it('skips oracle executable probing pre-generation for auto mode and validates verify.command once manifest exists', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-preflight-auto-oracle-'));
    try {
      const oracleDir = join(root, 'oracle');
      const spec = parseConfig({
        name: 'preflight-auto',
        stateDir: join(root, 'state'),
        source: { path: join(root, 'src'), languages: ['typescript'] },
        target: {
          path: join(root, 'out'),
          language: 'javascript',
          commands: { build: 'node --version', test: false, lint: false, format: false },
          oracle: { mode: 'auto', dir: oracleDir },
        },
        checks: { lint: 'off', autoFormat: false },
      }, root);

      expect(targetTools(spec)).toEqual(['node']);

      await mkdir(oracleDir, { recursive: true });
      await writeFile(join(oracleDir, 'oracle.manifest.json'), JSON.stringify({
        schemaVersion: 1,
        verify: { command: 'raa-missing-auto-oracle-bin-99999 verify' },
      }), 'utf8');
      expect(() => targetTools(spec)).toThrow('Missing target tool executable: raa-missing-auto-oracle-bin-99999');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
