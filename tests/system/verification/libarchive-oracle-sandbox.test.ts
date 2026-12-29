import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Sandbox, SandboxUnavailableError } from '@cadre-dev/framework/sandbox';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import { verifyConfinement } from '../../../src/platform.ts';
import { runInSandbox } from '../../../src/verification/sandbox.ts';
import type { DifferentialReport } from '../../../examples/libarchive/oracle/types.ts';

async function canConfine(): Promise<boolean> {
  if (process.platform === 'win32') return false;
  const dir = await mkdtemp(join(tmpdir(), 'raa-libarchive-confine-'));
  try {
    const sandbox = new Sandbox({ mode: 'auto', scratchBaseDir: dir });
    await verifyConfinement(sandbox, dir);
    return true;
  } catch (error) {
    if (error instanceof SandboxUnavailableError) return false;
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function createMinimalNodeStubBinaries(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const probeScript = [
    '#!/usr/bin/env node',
    "import { readFileSync, writeFileSync } from 'node:fs';",
    'const args = process.argv.slice(2);',
    'const sub = args[0];',
    "if (sub === 'version') {",
    '  console.log(JSON.stringify({',
    "    version: 'libarchive 3.8.12',",
    "    details: 'libarchive 3.8.12 zlib/1.3.1 liblzma/5.6.2 bz2lib/1.0.8 liblz4/1.10.0 libzstd/1.5.6 liblzo2/2.10 libxml2/2.9.13 CommonCrypto/system',",
    '  }));',
    '  process.exit(0);',
    '}',
    "if (sub === 'create') {",
    "  const specPath = args[args.indexOf('--spec') + 1];",
    "  const outPath = args[args.indexOf('--output') + 1];",
    "  const specText = readFileSync(specPath, 'utf8');",
    "  const isDump = specText.includes('format\\tshardump');",
    '  const script = isDump',
    "    ? '#!/bin/sh\\nprintf \"first portable entry payload\\\\n\" > one.txt\\nprintf \"\\\\000\\\\001\\\\002\\\\003\\\\377\\\\376\\\\375\\\\200\\\\100\\\\040\\\\020\\\\010\" > two.bin\\nexit 0\\n'",
    "    : '#!/bin/sh\\nprintf \"plain text shar content\\\\n\" > notes.txt\\nexit 0\\n';",
    "  writeFileSync(outPath, script, 'utf8');",
    '  console.log(\'{"status":"ok"}\');',
    '  process.exit(0);',
    '}',
    "if (sub === 'inspect') {",
    "  const file = args[args.length - 1] ?? '';",
    "  if (file.includes('streaming-96mb.tar.gz')) {",
    '    const entries = Array.from({ length: 3 }, (_, idx) => ({',
    '      pathname: `stream/large-part-${idx}.bin`,',
    "      filetype: 'file',",
    '      mode: 0o644,',
    '      nlink: 1,',
    '      size: 32 * 1024 * 1024,',
    '      uid: 1000,',
    '      gid: 1000,',
    "      uname: 'tester',",
    "      gname: 'staff',",
    '      mtime: 1700001000 + idx * 60,',
    '      mtime_nsec: 0,',
    '      atime: null,',
    '      atime_nsec: 0,',
    '      ctime: null,',
    '      ctime_nsec: 0,',
    '      is_encrypted: false,',
    '      is_metadata_encrypted: false,',
    '      xattrs: [],',
    '      sparse: [],',
    '      data_bytes: 32 * 1024 * 1024,',
    "      sha256: '0'.repeat(64),",
    '    }));',
    "    console.log(JSON.stringify({ status: 'ok', format: 'POSIX ustar format', filters: ['gzip'], warning_count: 0, warnings: [], entries }));",
    '    process.exit(0);',
    '  }',
    "  if (file.includes('malformed-')) {",
    "    console.log(JSON.stringify({ status: 'error', warning_count: 0, warnings: [], error: 'bomb', entries: [] }));",
    '    process.exit(1);',
    '  }',
    "  console.log(JSON.stringify({ status: 'ok', format: 'POSIX pax interchange format', filters: [], warning_count: 0, warnings: [], entries: [{ pathname: 'stream/part-a.bin', filetype: 'file', mode: 0o644, nlink: 1, size: 1, uid: 1000, gid: 1000, uname: 't', gname: 's', mtime: 1700000100, mtime_nsec: 0, xattrs: [], sparse: [], data_bytes: args.includes('--skip-data') ? null : 1, sha256: args.includes('--skip-data') ? null : '1'.repeat(64) }] }));",
    '  process.exit(0);',
    '}',
    "if (sub === 'extract') {",
    "  console.log(JSON.stringify({ status: 'error', extracted: 0, warning_count: 0, warnings: [], errors: ['blocked'] }));",
    '  process.exit(1);',
    '}',
    'process.exit(2);',
  ].join('\n');
  const probePath = join(dir, 'libarchive-probe');
  await writeFile(probePath, probeScript, 'utf8');
  await chmod(probePath, 0o755);
  for (const name of ['bsdtar', 'bsdcpio', 'bsdcat', 'bsdunzip']) {
    const file = join(dir, name);
    await writeFile(file, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(file, 0o755);
  }
}

describe('libarchive oracle OS sandbox compatibility', () => {
  it('runs oracle.ts differential with compiled rusage-exec, shar /bin/sh unpack, dynamic traversal, and report.json inside runInSandbox', async () => {
    if (!(await canConfine())) return;
    const ccCheck = spawnSync('cc', ['--version'], { encoding: 'utf8' });
    if (ccCheck.status !== 0) return;

    const root = await mkdtemp(join(tmpdir(), 'raa-libarchive-sbx-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const refDir = join(root, 'ref-bins');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(join(targetDir, 'crates', 'libarchive-cli', 'src'), { recursive: true });
      await mkdir(join(targetDir, 'target', 'debug'), { recursive: true });
      await writeFile(join(targetDir, 'Cargo.toml'), '[workspace]\nmembers = ["crates/libarchive-cli"]\nresolver = "2"\n');
      await writeFile(join(targetDir, 'Cargo.lock'), 'version = 4\n\n[[package]]\nname = "libarchive-cli"\nversion = "0.1.0"\n');
      await writeFile(
        join(targetDir, 'crates', 'libarchive-cli', 'Cargo.toml'),
        '[package]\nname = "libarchive-cli"\nversion = "0.1.0"\nedition = "2021"\n',
      );
      await writeFile(
        join(targetDir, 'crates', 'libarchive-cli', 'src', 'main.rs'),
        '#![forbid(unsafe_code)]\nfn main() {}\n',
      );

      await createMinimalNodeStubBinaries(refDir);
      await createMinimalNodeStubBinaries(join(targetDir, 'target', 'debug'));

      const rusageSrc = resolve('examples/libarchive/oracle/c/rusage-exec.c');
      const rusageBin = join(refDir, 'rusage-exec');
      const compileRes = spawnSync('cc', ['-std=c99', '-D_POSIX_C_SOURCE=200809L', '-D_DARWIN_C_SOURCE', '-D_DEFAULT_SOURCE', '-O2', rusageSrc, '-o', rusageBin], {
        encoding: 'utf8',
      });
      expect(compileRes.status).toBe(0);

      const oracleAssets = resolve('examples/libarchive/oracle');
      const spec = parseConfig(
        {
          name: 'libarchive-sbx-sys',
          stateDir: join(root, 'state'),
          source: { path: sourceDir, languages: ['c'] },
          target: {
            path: targetDir,
            language: 'rust',
            oracle: {
              command: `node "$RAA_ORACLE_ASSETS/oracle.ts" differential --target "$RAA_TARGET_PATH" --reference-dir "${refDir}" --skip-upstream-uu`,
              assetsPath: oracleAssets,
              readablePaths: [refDir],
              network: 'none',
              confinement: 'confined',
            },
          },
        },
        root,
      );

      const ac = new AbortController();
      await runInSandbox(spec, { cwd: targetDir, sourceRoot: sourceDir, signal: ac.signal }, async job => {
        for (const caseId of [
          'format-shar-and-shardump-write',
          'streaming-large-and-bomb-bounds',
          'security-path-traversal-hardening',
        ]) {
          const res = await job.exec(
            `${spec.target.oracle!.command} --case ${caseId}`,
            { RAA_ORACLE_FILTER: caseId },
            { oracle: true },
          );
          expect(res.exitCode, `case ${caseId} stderr=${res.stderr} stdout=${res.stdout}`).toBe(0);
          expect(res.stdout).toContain(`PASS [${caseId}]`);
        }

        const failRes = await job.exec(
          `${spec.target.oracle!.command} --case nonexistent-case`,
          undefined,
          { oracle: true },
        );
        expect(failRes.exitCode).toBe(2);
        expect(failRes.logDir).toBeTruthy();
        const stderrLog = await readFile(join(failRes.logDir!, 'oracle.stderr.log'), 'utf8');
        expect(stderrLog).toContain('Unknown oracle case: nonexistent-case');
      });

      const rusageOutFile = join(root, 'rusage-check.json');
      const directRusage = spawnSync(rusageBin, ['--rusage-out', rusageOutFile, '--', process.execPath, '-e', 'process.exit(0)'], {
        encoding: 'utf8',
      });
      expect(directRusage.status).toBe(0);
      const parsedRusage = JSON.parse(await readFile(rusageOutFile, 'utf8')) as { max_rss_bytes: number; exit_code: number };
      expect(parsedRusage.exit_code).toBe(0);
      expect(parsedRusage.max_rss_bytes).toBeGreaterThan(512 * 1024);

      const reportTypeCheck: Partial<DifferentialReport> = { mode: 'differential' };
      expect(reportTypeCheck.mode).toBe('differential');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
