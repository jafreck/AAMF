import { spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

const NATIVE_PROBE_STUB_C = `
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static volatile unsigned char rss_floor[1024 * 1024];

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  const char *sub = argv[1];
  if (strcmp(sub, "version") == 0) {
    puts("{\\"version\\":\\"libarchive 3.8.12\\",\\"details\\":\\"libarchive 3.8.12 zlib/1.3.1 liblzma/5.6.2 bz2lib/1.0.8 liblz4/1.10.0 libzstd/1.5.6 liblzo2/2.10 libxml2/2.9.13 CommonCrypto/system\\"}");
    return 0;
  }
  if (strcmp(sub, "create") == 0) {
    const char *spec_path = NULL;
    const char *out_path = NULL;
    for (int i = 2; i + 1 < argc; i++) {
      if (strcmp(argv[i], "--spec") == 0) spec_path = argv[i + 1];
      if (strcmp(argv[i], "--output") == 0) out_path = argv[i + 1];
    }
    if (!spec_path || !out_path) return 2;
    FILE *sf = fopen(spec_path, "rb");
    if (!sf) return 2;
    char buf[8192];
    size_t n = fread(buf, 1, sizeof(buf) - 1, sf);
    buf[n] = '\\0';
    fclose(sf);
    int is_dump = strstr(buf, "format\\tshardump") != NULL;
    FILE *of = fopen(out_path, "wb");
    if (!of) return 2;
    if (is_dump) {
      fputs("#!/bin/sh\\nprintf 'first portable entry payload\\\\n' > one.txt\\nprintf '\\\\000\\\\001\\\\002\\\\003\\\\377\\\\376\\\\375\\\\200\\\\100\\\\040\\\\020\\\\010' > two.bin\\nexit 0\\n", of);
    } else {
      fputs("#!/bin/sh\\nprintf 'plain text shar content\\\\n' > notes.txt\\nexit 0\\n", of);
    }
    fclose(of);
    puts("{\\"status\\":\\"ok\\"}");
    return 0;
  }
  if (strcmp(sub, "inspect") == 0) {
    for (size_t i = 0; i < sizeof(rss_floor); i += 4096) rss_floor[i] = 1;
    const char *file = argv[argc - 1];
    int skip_data = 0;
    for (int i = 2; i < argc; i++) {
      if (strcmp(argv[i], "--skip-data") == 0) skip_data = 1;
    }
    if (strstr(file, "streaming-96mb.tar.gz") != NULL) {
      fputs("{\\"status\\":\\"ok\\",\\"format\\":\\"POSIX ustar format\\",\\"filters\\":[\\"gzip\\"],\\"warning_count\\":0,\\"warnings\\":[],\\"entries\\":[", stdout);
      for (int idx = 0; idx < 3; idx++) {
        if (idx > 0) fputc(',', stdout);
        printf("{\\"pathname\\":\\"stream/large-part-%d.bin\\",\\"filetype\\":\\"file\\",\\"mode\\":420,\\"nlink\\":1,\\"size\\":33554432,\\"uid\\":1000,\\"gid\\":1000,\\"uname\\":\\"tester\\",\\"gname\\":\\"staff\\",\\"mtime\\":%d,\\"mtime_nsec\\":0,\\"atime\\":null,\\"atime_nsec\\":0,\\"ctime\\":null,\\"ctime_nsec\\":0,\\"is_encrypted\\":false,\\"is_metadata_encrypted\\":false,\\"xattrs\\":[],\\"sparse\\":[],\\"data_bytes\\":33554432,\\"sha256\\":\\"0000000000000000000000000000000000000000000000000000000000000000\\"}", idx, 1700001000 + idx * 60);
      }
      puts("]}");
      return 0;
    }
    if (strstr(file, "malformed-") != NULL) {
      puts("{\\"status\\":\\"error\\",\\"warning_count\\":0,\\"warnings\\":[],\\"error\\":\\"bomb\\",\\"entries\\":[]}");
      return 1;
    }
    if (skip_data) {
      puts("{\\"status\\":\\"ok\\",\\"format\\":\\"POSIX pax interchange format\\",\\"filters\\":[],\\"warning_count\\":0,\\"warnings\\":[],\\"entries\\":[{\\"pathname\\":\\"stream/part-a.bin\\",\\"filetype\\":\\"file\\",\\"mode\\":420,\\"nlink\\":1,\\"size\\":1,\\"uid\\":1000,\\"gid\\":1000,\\"uname\\":\\"t\\",\\"gname\\":\\"s\\",\\"mtime\\":1700000100,\\"mtime_nsec\\":0,\\"xattrs\\":[],\\"sparse\\":[],\\"data_bytes\\":null,\\"sha256\\":null}]}");
    } else {
      puts("{\\"status\\":\\"ok\\",\\"format\\":\\"POSIX pax interchange format\\",\\"filters\\":[],\\"warning_count\\":0,\\"warnings\\":[],\\"entries\\":[{\\"pathname\\":\\"stream/part-a.bin\\",\\"filetype\\":\\"file\\",\\"mode\\":420,\\"nlink\\":1,\\"size\\":1,\\"uid\\":1000,\\"gid\\":1000,\\"uname\\":\\"t\\",\\"gname\\":\\"s\\",\\"mtime\\":1700000100,\\"mtime_nsec\\":0,\\"xattrs\\":[],\\"sparse\\":[],\\"data_bytes\\":1,\\"sha256\\":\\"1111111111111111111111111111111111111111111111111111111111111111\\"}]}");
    }
    return 0;
  }
  if (strcmp(sub, "extract") == 0) {
    puts("{\\"status\\":\\"error\\",\\"extracted\\":0,\\"warning_count\\":0,\\"warnings\\":[],\\"errors\\":[\\"blocked\\"]}");
    return 1;
  }
  return 2;
}
`;

async function installNativeStubBinaries(dir: string, compiledProbeBin: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const probePath = join(dir, 'libarchive-probe');
  await copyFile(compiledProbeBin, probePath);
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

      const probeStubSrc = join(root, 'stub-probe.c');
      const probeStubBin = join(root, 'stub-probe');
      await writeFile(probeStubSrc, NATIVE_PROBE_STUB_C, 'utf8');
      const stubCompileRes = spawnSync('cc', ['-std=c99', '-O2', probeStubSrc, '-o', probeStubBin], {
        encoding: 'utf8',
      });
      expect(stubCompileRes.status, stubCompileRes.stderr).toBe(0);

      await installNativeStubBinaries(refDir, probeStubBin);
      await installNativeStubBinaries(join(targetDir, 'target', 'debug'), probeStubBin);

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
