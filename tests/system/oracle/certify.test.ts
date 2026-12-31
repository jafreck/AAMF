import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import {
  certifyOracle,
  createOracleCertifier,
  readOracleMetadata,
  writeOracleMetadata,
  type OracleMetadata,
} from '../../../src/oracle/index.ts';

function makeRunnerScript(options: { readonly vacuous?: boolean; readonly checkBuildDir?: boolean } = {}): string {
  return [
    "import { existsSync, readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "const mode = process.env.RAA_ORACLE_MODE ?? 'verify';",
    "const filter = process.env.RAA_ORACLE_FILTER ?? '';",
    "const sourceDir = process.env.RAA_SOURCE_PATH;",
    "const targetDir = process.env.RAA_TARGET_PATH;",
    ...(options.checkBuildDir
      ? [
          "const buildDir = process.env.RAA_SOURCE_BUILD_DIR;",
          "if (!buildDir || !existsSync(join(buildDir, 'built.txt'))) {",
          "  console.error('missing RAA_SOURCE_BUILD_DIR artifact');",
          '  process.exit(4);',
          '}',
        ]
      : []),
    "const srcVal = readFileSync(join(sourceDir, 'value.txt'), 'utf8').trim();",
    "if (filter === 'failing-suite') { console.error('forced failure'); process.exit(3); }",
    "if (mode === 'certify') {",
    "  if (srcVal !== '42') { console.error('unexpected source'); process.exit(2); }",
    "  console.log('self-parity ok:' + (filter || 'all'));",
    '  process.exit(0);',
    '}',
    ...(options.vacuous
      ? ['process.exit(0);']
      : [
          "const targetFile = join(targetDir, 'value.txt');",
          'if (!existsSync(targetFile)) { console.error("missing target output"); process.exit(7); }',
          "const targetVal = readFileSync(targetFile, 'utf8').trim();",
          'if (targetVal !== srcVal) { console.error("mismatch"); process.exit(8); }',
          'process.exit(0);',
        ]),
  ].join('\n');
}

function makeMeta(overrides: Partial<OracleMetadata> = {}): OracleMetadata {
  return {
    schemaVersion: 1,
    command: 'node "$RAA_ORACLE_DIR/runner.mjs"',
    network: 'none',
    confinement: 'confined',
    targetContract: {
      summary: 'Writes value.txt matching source value',
      entrypoint: 'value.txt',
      boundary: 'cli',
      invariants: ['Matches 42'],
      outOfScope: [],
    },
    suites: [
      { id: 'smoke', root: 'suites/smoke', description: 'Smoke check', sources: ['value.txt'], communities: [] },
      { id: 'failing-suite', root: 'suites/fail', description: 'Fails when filtered', sources: ['value.txt'], communities: [] },
    ],
    ...overrides,
  };
}

describe('OS-confined differential oracle certifier', () => {
  it('certifies a sound oracle, rejects vacuously-green oracles, and honors RAA_ORACLE_FILTER', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-oracle-cert-'));
    const signal = new AbortController().signal;
    try {
      const srcDir = join(root, 'src');
      const outDir = join(root, 'out');
      const oracleDir = join(root, 'oracle');
      await Promise.all([
        mkdir(srcDir, { recursive: true }),
        mkdir(outDir, { recursive: true }),
        mkdir(oracleDir, { recursive: true }),
      ]);
      await writeFile(join(srcDir, 'value.txt'), '42\n', 'utf8');
      await writeFile(join(oracleDir, 'runner.mjs'), makeRunnerScript(), 'utf8');
      await writeOracleMetadata(oracleDir, makeMeta());

      const spec = parseConfig({
        name: 'sys-oracle',
        stateDir: join(root, 'state'),
        source: { path: srcDir, languages: ['typescript'] },
        target: {
          path: outDir,
          language: 'javascript',
          oracle: { dir: oracleDir, auto: true },
        },
      }, root);

      const sound = await certifyOracle(
        spec,
        { oracleDir, sourceFingerprint: 'fp-sound', writeProvenance: true },
        signal,
      );
      expect(sound.passed).toBe(true);
      expect(sound.negativeControlExitCode).toBe(7);
      expect(sound.oracleDigest).toBeTruthy();

      const stamped = await readOracleMetadata(oracleDir);
      expect(stamped.provenance?.status).toBe('certified');
      expect(stamped.provenance?.negativeControlExitCode).toBe(7);

      const certifier = createOracleCertifier(spec, { sourceFingerprint: 'fp-sound' });
      const filteredPass = await certifier({
        cwd: oracleDir,
        sourceRoot: srcDir,
        signal,
        scope: 'unit',
        unit: { id: 'smoke', root: 'suites/smoke' },
      });
      expect(filteredPass.every(c => c.passed)).toBe(true);

      const filteredFail = await certifier({
        cwd: oracleDir,
        sourceRoot: srcDir,
        signal,
        scope: 'unit',
        unit: { id: 'failing-suite', root: 'suites/fail' },
      });
      expect(filteredFail.some(c => !c.passed)).toBe(true);

      await writeFile(join(oracleDir, 'runner.mjs'), makeRunnerScript({ vacuous: true }), 'utf8');
      const vacuous = await certifyOracle(spec, { oracleDir, sourceFingerprint: 'fp-sound' }, signal);
      expect(vacuous.passed).toBe(false);
      expect(vacuous.negativeControlExitCode).toBe(0);
      expect(vacuous.checks.some(c => !c.passed && c.output.includes('vacuously green'))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('caches sourceBuild per sourceFingerprint and mounts $RAA_SOURCE_BUILD_DIR read-only', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-oracle-build-'));
    const signal = new AbortController().signal;
    try {
      const srcDir = join(root, 'src');
      const outDir = join(root, 'out');
      const oracleDir = join(root, 'oracle');
      await Promise.all([
        mkdir(srcDir, { recursive: true }),
        mkdir(outDir, { recursive: true }),
        mkdir(oracleDir, { recursive: true }),
      ]);
      await writeFile(join(srcDir, 'value.txt'), '42\n', 'utf8');
      await writeFile(join(oracleDir, 'runner.mjs'), makeRunnerScript({ checkBuildDir: true }), 'utf8');
      await writeOracleMetadata(oracleDir, makeMeta({
        sourceBuild: 'node -e "require(\'node:fs\').writeFileSync(process.env.RAA_SOURCE_BUILD_DIR + \'/built.txt\', String(Date.now()))"',
      }));

      const spec = parseConfig({
        name: 'sys-oracle-build',
        stateDir: join(root, 'state'),
        source: { path: srcDir, languages: ['typescript'] },
        target: {
          path: outDir,
          language: 'javascript',
          oracle: { dir: oracleDir, auto: true },
        },
      }, root);

      const first = await certifyOracle(spec, { oracleDir, sourceFingerprint: 'fp-build-1' }, signal);
      expect(first.passed).toBe(true);
      const builtFile = join(root, 'state', 'oracle-source-build', 'fp-build-1', 'built.txt');
      const stamp1 = await readFile(builtFile, 'utf8');

      const second = await certifyOracle(spec, { oracleDir, sourceFingerprint: 'fp-build-1' }, signal);
      expect(second.passed).toBe(true);
      const stamp2 = await readFile(builtFile, 'utf8');
      expect(stamp2).toBe(stamp1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
