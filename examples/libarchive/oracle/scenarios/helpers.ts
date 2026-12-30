import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MismatchError, SetupError } from '../errors.ts';
import type {
  BinarySet,
  CoverageCategory,
  ExecFn,
  ExecResult,
  InspectOptions,
  NormalizedInspectResult,
  NormalizedReadDiskEntry,
  ProbeInspectResult,
  ProbeReadDiskEntry,
  ProducedArchive,
  ScenarioRunOutput,
} from '../types.ts';
import { asBuffer, asUtf8, assertNoCrash, fileExists, firstDiff, mustExec, snapshotDirectory } from '../util.ts';

export interface ScenarioContext {
  binaries: BinarySet;
  fixturesDir: string;
  workDir: string;
  exec: ExecFn;
  seed: number;
  rusageExec?: string;
  requireUpstreamUu?: boolean;
  isRelease?: boolean;
}

export interface Scenario {
  id: string;
  category: CoverageCategory;
  unit: string;
  run: (ctx: ScenarioContext) => Promise<ScenarioRunOutput>;
  compare?: (refResult: unknown, candResult: unknown) => string | null;
}

export function normalizeFormatName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const lower = raw.toLowerCase().trim();
  if (lower.includes('pax') && lower.includes('restricted')) return 'tar-paxr';
  if (lower.includes('pax')) return 'tar-pax';
  if (lower.includes('ustar')) return 'tar-ustar';
  if (lower.includes('gnu tar') || lower === 'gnutar') return 'tar-gnu';
  if (lower.includes('v7 tar') || lower === 'v7tar') return 'tar-v7';
  if (lower.includes('tar')) return 'tar';
  if (lower.includes('cpio') && (lower.includes('nocrc') || lower.includes('newc'))) return 'cpio-newc';
  if (lower.includes('cpio') && lower.includes('crc')) return 'cpio-crc';
  if (lower.includes('cpio') && lower.includes('svr4')) return 'cpio-newc';
  if (lower.includes('cpio') && (lower.includes('octet') || lower.includes('odc') || lower.includes('posix'))) {
    return 'cpio-odc';
  }
  if (lower.includes('cpio') && lower.includes('pwb')) return 'cpio-pwb';
  if (lower.includes('cpio')) return 'cpio';
  if (lower.includes('zip') && !lower.includes('7-zip') && !lower.includes('7zip')) return 'zip';
  if (lower.includes('7-zip') || lower.includes('7zip')) return '7zip';
  if (lower.includes('ar') && lower.includes('gnu')) return 'ar-gnu';
  if (lower.includes('ar') && lower.includes('bsd')) return 'ar-bsd';
  if (lower === 'ar' || lower.includes('ar archive')) return 'ar';
  if (lower.includes('iso9660') || lower.includes('iso 9660')) return 'iso9660';
  if (lower.includes('mtree')) return 'mtree';
  if (lower.includes('xar')) return 'xar';
  if (lower.includes('warc')) return 'warc';
  if (lower.includes('rar5')) return 'rar5';
  if (lower.includes('rar')) return 'rar';
  if (lower.includes('cab')) return 'cab';
  if (lower.includes('lha')) return 'lha';
  if (lower.includes('raw')) return 'raw';
  if (lower.includes('empty')) return 'empty';
  return lower;
}

export function normalizeInspectResult(parsed: ProbeInspectResult): NormalizedInspectResult {
  const entries = (parsed.entries ?? []).map(entry => ({
    pathname: entry.pathname,
    filetype: entry.filetype,
    mode: entry.mode,
    nlink: entry.nlink ?? null,
    size: entry.size,
    uid: entry.uid,
    gid: entry.gid,
    uname: entry.uname,
    gname: entry.gname,
    mtime: entry.mtime,
    mtime_nsec: entry.mtime_nsec ?? 0,
    atime: entry.atime ?? null,
    atime_nsec: entry.atime_nsec ?? 0,
    ctime: entry.ctime ?? null,
    ctime_nsec: entry.ctime_nsec ?? 0,
    symlink: entry.symlink ?? null,
    hardlink: entry.hardlink ?? null,
    rdevmajor: entry.rdevmajor ?? 0,
    rdevminor: entry.rdevminor ?? 0,
    is_encrypted: Boolean(entry.is_encrypted),
    is_metadata_encrypted: Boolean(entry.is_metadata_encrypted),
    fflags: entry.fflags ?? null,
    acl: entry.acl ?? null,
    acl_default: entry.acl_default ?? null,
    xattrs: [...(entry.xattrs ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    sparse: entry.sparse ?? [],
    data_bytes: entry.data_bytes ?? null,
    sha256: entry.sha256 ?? null,
  }));
  return {
    status: parsed.status,
    format: normalizeFormatName(parsed.format),
    filters: parsed.filters ?? [],
    entries,
  };
}

export function normalizeReadDiskEntries(entries: readonly ProbeReadDiskEntry[] | undefined): NormalizedReadDiskEntry[] {
  return [...(entries ?? [])]
    .map(entry => {
      const isDir = entry.filetype === 'dir';
      const isSymlink = entry.filetype === 'symlink';
      return {
        pathname: entry.pathname,
        filetype: entry.filetype,
        mode: isSymlink ? null : (entry.mode ?? null),
        size: isDir ? null : entry.size,
        nlink: isDir ? null : entry.nlink,
        uid: typeof entry.uid === 'number' ? entry.uid : null,
        gid: typeof entry.gid === 'number' ? entry.gid : null,
        uname: entry.uname ?? null,
        gname: entry.gname ?? null,
        mtime: isDir || isSymlink ? null : (entry.mtime ?? null),
        symlink: entry.symlink ?? null,
        rdevmajor: entry.rdevmajor ?? 0,
        rdevminor: entry.rdevminor ?? 0,
        fflags: entry.fflags ?? null,
        xattrs: [...(entry.xattrs ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
        sparse: entry.sparse ?? [],
      };
    })
    .sort((a, b) => a.pathname.localeCompare(b.pathname));
}

export function parseJsonOutput<T>(result: ExecResult, label: string, caseId?: string, phaseId?: string): T {
  assertNoCrash(result, label, caseId, phaseId);
  const trimmed = asUtf8(result.stdout).trim();
  if (!trimmed) {
    throw new MismatchError(
      `${label} produced empty output (exit ${result.status}): ${asUtf8(result.stderr).slice(0, 300)}`,
      { caseId, phaseId },
    );
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new MismatchError(`${label} emitted invalid JSON (${message}): ${trimmed.slice(0, 300)}`, {
      caseId,
      phaseId,
    });
  }
}

export async function readRequiredOutput(
  filePath: string,
  label: string,
  caseId: string,
  phaseId: string,
): Promise<Buffer> {
  if (!(await fileExists(filePath))) {
    throw new MismatchError(`${label} did not produce expected output file ${filePath}`, { caseId, phaseId });
  }
  return readFile(filePath);
}

export function runProbeInspect(
  probeBin: string,
  archivePath: string,
  options: InspectOptions,
  exec: ExecFn,
  caseId?: string,
  phaseId?: string,
  execEnv?: NodeJS.ProcessEnv,
): { result: ExecResult; parsed: ProbeInspectResult } {
  const args = ['inspect'];
  if (options.raw) args.push('--raw');
  if (options.skipData) args.push('--skip-data');
  if (options.noSeek) args.push('--no-seek');
  if (options.chunkSize !== undefined) args.push('--chunk-size', String(options.chunkSize));
  if (options.maxExpandBytes !== undefined) args.push('--max-expand-bytes', String(options.maxExpandBytes));
  for (const pass of options.passphrases ?? []) args.push('--passphrase', pass);
  for (const opt of options.options ?? []) args.push('--option', opt);
  args.push(archivePath);
  const result = exec(probeBin, args, execEnv ? { env: execEnv } : undefined);
  return {
    result,
    parsed: parseJsonOutput<ProbeInspectResult>(result, `libarchive-probe inspect (${archivePath})`, caseId, phaseId),
  };
}

export function stripVolatileFields(
  res: NormalizedInspectResult,
  options: { format?: string; cliInterop?: string; stripDiskTimes?: boolean } = {},
): NormalizedInspectResult {
  const fmt = options.format ?? res.format ?? '';
  const isWallClock = fmt === 'iso9660' || fmt === 'xar' || fmt === 'warc';
  const stripDisk = Boolean(options.stripDiskTimes) || options.cliInterop === 'bsdtar' || options.cliInterop === 'bsdcpio' || options.cliInterop === 'bsdunzip';
  if (!isWallClock && !stripDisk) return res;
  return {
    ...res,
    entries: res.entries.map(e => ({
      ...e,
      atime: null,
      atime_nsec: 0,
      ctime: null,
      ctime_nsec: 0,
      mtime: (fmt === 'iso9660' && e.pathname === '.') || options.cliInterop === 'bsdcpio' ? null : e.mtime,
      mtime_nsec: (fmt === 'iso9660' && e.pathname === '.') || options.cliInterop === 'bsdcpio' ? 0 : e.mtime_nsec,
    })),
  };
}

export function entryMetadataSummary(result: NormalizedInspectResult): unknown[] {
  return result.entries.map(e => ({
    pathname: e.pathname,
    filetype: e.filetype,
    mode: e.mode,
    size: e.size,
    mtime: e.mtime,
    symlink: e.symlink,
    hardlink: e.hardlink,
  }));
}

export async function extractWithBsdtar(
  bsdtarBin: string,
  archivePath: string,
  destDir: string,
  exec: ExecFn,
  caseId: string,
  phaseId: string,
  extraArgs: readonly string[] = [],
) {
  await mkdir(destDir, { recursive: true });
  mustExec(exec, bsdtarBin, ['-xpf', archivePath, '-C', destDir, ...extraArgs], {
    label: `${phaseId} bsdtar -xpf`,
    caseId,
    phaseId,
  });
  return snapshotDirectory(destDir);
}

export async function measurePeakRss(
  rusageExec: string,
  rusageOut: string,
  command: string,
  args: string[],
  exec: ExecFn,
  caseId: string,
  phaseId: string,
): Promise<{ result: ExecResult; maxRssBytes: number }> {
  const result = exec(rusageExec, ['--rusage-out', rusageOut, '--', command, ...args]);
  assertNoCrash(result, `${command} (rusage)`, caseId, phaseId);
  if (!(await fileExists(rusageOut))) {
    throw new SetupError(`rusage-exec did not write metrics file ${rusageOut}`);
  }
  const parsed = JSON.parse(await readFile(rusageOut, 'utf8')) as { max_rss_bytes?: unknown };
  if (typeof parsed.max_rss_bytes !== 'number' || !Number.isFinite(parsed.max_rss_bytes)) {
    throw new SetupError(`Invalid rusage-exec output in ${rusageOut}`);
  }
  return { result, maxRssBytes: parsed.max_rss_bytes };
}

export async function verifyBidirectionalInterop(
  scenarioId: string,
  refBinaries: BinarySet,
  candBinaries: BinarySet,
  refOutput: ScenarioRunOutput,
  candOutput: ScenarioRunOutput,
  workDir: string,
  exec: ExecFn,
): Promise<number> {
  const refByLabel = new Map<string, ProducedArchive>(refOutput.producedArchives.map(a => [a.label, a]));
  let checks = 0;

  for (const candArchive of candOutput.producedArchives) {
    const refArchive = refByLabel.get(candArchive.label);
    const safeLabel = candArchive.label.replace(/[^a-z0-9_.-]/gi, '_');
    const inspectOpts = candArchive.inspectOpts ?? (candArchive.passphrase ? { passphrases: [candArchive.passphrase] } : {});

    if (candArchive.cliInterop === 'bsdcat') {
      const refOnCand = mustExec(exec, refBinaries.bsdcat, [candArchive.path], {
        label: `C bsdcat on Rust ${candArchive.label}`,
        caseId: scenarioId,
        phaseId: `c-bsdcat-on-rust-${candArchive.label}`,
        options: { encoding: null },
      });
      const candSelf = mustExec(exec, candBinaries.bsdcat, [candArchive.path], {
        label: `Rust bsdcat on Rust ${candArchive.label}`,
        caseId: scenarioId,
        phaseId: `rust-bsdcat-self-${candArchive.label}`,
        options: { encoding: null },
      });
      if (!asBuffer(refOnCand.stdout).equals(asBuffer(candSelf.stdout))) {
        throw new MismatchError(`C bsdcat output disagreed with Rust bsdcat on Rust-created ${candArchive.label}`, {
          caseId: scenarioId,
          phaseId: `c-bsdcat-on-rust-${candArchive.label}`,
        });
      }
      checks += 1;
      if (refArchive) {
        const candOnRef = mustExec(exec, candBinaries.bsdcat, [refArchive.path], {
          label: `Rust bsdcat on C ${candArchive.label}`,
          caseId: scenarioId,
          phaseId: `rust-bsdcat-on-c-${candArchive.label}`,
          options: { encoding: null },
        });
        if (!asBuffer(candOnRef.stdout).equals(asBuffer(refOnCand.stdout))) {
          throw new MismatchError(`Rust bsdcat output disagreed with C bsdcat on C-created ${candArchive.label}`, {
            caseId: scenarioId,
            phaseId: `rust-bsdcat-on-c-${candArchive.label}`,
          });
        }
        checks += 1;
      }
      continue;
    }

    const refReadCand = runProbeInspect(
      refBinaries['libarchive-probe'],
      candArchive.path,
      inspectOpts,
      exec,
      scenarioId,
      `ref-read-${candArchive.label}`,
    );
    if (refReadCand.result.status !== 0 || refReadCand.parsed.status !== 'ok') {
      throw new MismatchError(
        `Reference C libarchive rejected Rust-written ${candArchive.label}: ${refReadCand.parsed.error ?? asUtf8(refReadCand.result.stderr)}`,
        { caseId: scenarioId, phaseId: `ref-read-${candArchive.label}` },
      );
    }
    const refReadCandNorm = normalizeInspectResult(refReadCand.parsed);
    const candSelfNorm =
      candArchive.selfInspected ??
      normalizeInspectResult(
        runProbeInspect(candBinaries['libarchive-probe'], candArchive.path, inspectOpts, exec, scenarioId, `cand-self-read-${candArchive.label}`).parsed,
      );
    const rustToCDiff = firstDiff(
      stripVolatileFields(candSelfNorm, { format: candArchive.format, cliInterop: candArchive.cliInterop }),
      stripVolatileFields(refReadCandNorm, { format: candArchive.format, cliInterop: candArchive.cliInterop }),
    );
    if (rustToCDiff) {
      throw new MismatchError(`Bidirectional Rust->C inspect mismatch on ${candArchive.label}: ${rustToCDiff}`, {
        caseId: scenarioId,
        phaseId: `ref-read-${candArchive.label}`,
      });
    }
    checks += 1;

    if (!refArchive) continue;

    const refExpected =
      refArchive.selfInspected ??
      (() => {
        const res = runProbeInspect(
          refBinaries['libarchive-probe'],
          refArchive.path,
          inspectOpts,
          exec,
          scenarioId,
          `ref-self-read-${candArchive.label}`,
        );
        if (res.result.status !== 0 || res.parsed.status !== 'ok') {
          throw new SetupError(
            `Reference C libarchive failed self-inspect on ${candArchive.label}: ${res.parsed.error ?? asUtf8(res.result.stderr)}`,
          );
        }
        return normalizeInspectResult(res.parsed);
      })();

    const normOpts = {
      format: candArchive.format ?? refExpected.format ?? undefined,
      cliInterop: candArchive.cliInterop,
      stripDiskTimes:
        Boolean(candArchive.stripDiskTimes) ||
        candArchive.cliInterop === 'bsdtar' ||
        candArchive.cliInterop === 'bsdcpio' ||
        candArchive.cliInterop === 'bsdunzip',
    };
    const rustVsRefBaseline = firstDiff(
      stripVolatileFields(refExpected, normOpts),
      stripVolatileFields(refReadCandNorm, normOpts),
    );
    if (rustVsRefBaseline) {
      throw new MismatchError(
        `Rust-written ${candArchive.label} differed from C-written baseline when read by C: ${rustVsRefBaseline}`,
        { caseId: scenarioId, phaseId: `ref-read-${candArchive.label}` },
      );
    }

    if (candArchive.wrongPassphrase) {
      const candDenied = runProbeInspect(
        candBinaries['libarchive-probe'],
        refArchive.path,
        { passphrases: [candArchive.wrongPassphrase] },
        exec,
        scenarioId,
        `cand-wrong-pass-ref-${candArchive.label}`,
      );
      if (candDenied.result.status === 0 && candDenied.parsed.status === 'ok') {
        throw new MismatchError(`Rust reader accepted wrong passphrase on C-written ${candArchive.label}`, {
          caseId: scenarioId,
          phaseId: `cand-wrong-pass-ref-${candArchive.label}`,
        });
      }
    }

    const candReadRef = runProbeInspect(
      candBinaries['libarchive-probe'],
      refArchive.path,
      inspectOpts,
      exec,
      scenarioId,
      `cand-read-ref-${candArchive.label}`,
    );
    if (candReadRef.result.status !== 0 || candReadRef.parsed.status !== 'ok') {
      throw new MismatchError(
        `Rust reader rejected C-written ${candArchive.label}: ${candReadRef.parsed.error ?? asUtf8(candReadRef.result.stderr)}`,
        { caseId: scenarioId, phaseId: `cand-read-ref-${candArchive.label}` },
      );
    }
    const cToRustDiff = firstDiff(
      stripVolatileFields(refExpected, normOpts),
      stripVolatileFields(normalizeInspectResult(candReadRef.parsed), normOpts),
    );
    if (cToRustDiff) {
      throw new MismatchError(`Bidirectional C->Rust inspect mismatch on ${candArchive.label}: ${cToRustDiff}`, {
        caseId: scenarioId,
        phaseId: `cand-read-ref-${candArchive.label}`,
      });
    }
    checks += 1;

    if (candArchive.crossExtract) {
      const passArgs = candArchive.passphrase ? ['--passphrase', candArchive.passphrase] : [];
      const refExtRef = await extractWithBsdtar(
        refBinaries.bsdtar,
        refArchive.path,
        join(workDir, `xext-c-on-c-${safeLabel}`),
        exec,
        scenarioId,
        `c-extract-c-${candArchive.label}`,
        passArgs,
      );
      const refExtCand = await extractWithBsdtar(
        refBinaries.bsdtar,
        candArchive.path,
        join(workDir, `xext-c-on-rust-${safeLabel}`),
        exec,
        scenarioId,
        `c-extract-rust-${candArchive.label}`,
        passArgs,
      );
      const diffRustToCExt = firstDiff(refExtRef, refExtCand);
      if (diffRustToCExt) {
        throw new MismatchError(`Bidirectional Rust->C extract mismatch on ${candArchive.label}: ${diffRustToCExt}`, {
          caseId: scenarioId,
          phaseId: `c-extract-rust-${candArchive.label}`,
        });
      }
      const candExtRef = await extractWithBsdtar(
        candBinaries.bsdtar,
        refArchive.path,
        join(workDir, `xext-rust-on-c-${safeLabel}`),
        exec,
        scenarioId,
        `rust-extract-c-${candArchive.label}`,
        passArgs,
      );
      const diffCToRustExt = firstDiff(refExtRef, candExtRef);
      if (diffCToRustExt) {
        throw new MismatchError(`Bidirectional C->Rust extract mismatch on ${candArchive.label}: ${diffCToRustExt}`, {
          caseId: scenarioId,
          phaseId: `rust-extract-c-${candArchive.label}`,
        });
      }
      checks += 2;
    }

    if (candArchive.cliInterop === 'bsdtar') {
      const refListCand = mustExec(exec, refBinaries.bsdtar, ['-tf', candArchive.path], {
        label: `C bsdtar -tf on Rust ${candArchive.label}`,
        caseId: scenarioId,
        phaseId: `c-bsdtar-list-${candArchive.label}`,
      });
      const candListRef = mustExec(exec, candBinaries.bsdtar, ['-tf', refArchive.path], {
        label: `Rust bsdtar -tf on C ${candArchive.label}`,
        caseId: scenarioId,
        phaseId: `rust-bsdtar-list-${candArchive.label}`,
      });
      const listDiff = firstDiff(
        asUtf8(refListCand.stdout).split(/\r?\n/).filter(Boolean).sort(),
        asUtf8(candListRef.stdout).split(/\r?\n/).filter(Boolean).sort(),
      );
      if (listDiff) {
        throw new MismatchError(`Bidirectional bsdtar -tf mismatch on ${candArchive.label}: ${listDiff}`, {
          caseId: scenarioId,
          phaseId: `cli-bsdtar-interop-${candArchive.label}`,
        });
      }
      checks += 1;
    } else if (candArchive.cliInterop === 'bsdcpio') {
      const [candBytes, refBytes] = await Promise.all([readFile(candArchive.path), readFile(refArchive.path)]);
      const refListCand = mustExec(exec, refBinaries.bsdcpio, ['-it', '--quiet'], {
        label: `C bsdcpio -it on Rust ${candArchive.label}`,
        caseId: scenarioId,
        phaseId: `c-bsdcpio-list-${candArchive.label}`,
        options: { input: candBytes },
      });
      const candListRef = mustExec(exec, candBinaries.bsdcpio, ['-it', '--quiet'], {
        label: `Rust bsdcpio -it on C ${candArchive.label}`,
        caseId: scenarioId,
        phaseId: `rust-bsdcpio-list-${candArchive.label}`,
        options: { input: refBytes },
      });
      const listDiff = firstDiff(
        asUtf8(refListCand.stdout).split(/\r?\n/).filter(Boolean).sort(),
        asUtf8(candListRef.stdout).split(/\r?\n/).filter(Boolean).sort(),
      );
      if (listDiff) {
        throw new MismatchError(`Bidirectional bsdcpio -it mismatch on ${candArchive.label}: ${listDiff}`, {
          caseId: scenarioId,
          phaseId: `cli-bsdcpio-interop-${candArchive.label}`,
        });
      }
      checks += 1;
    } else if (candArchive.cliInterop === 'bsdunzip' && candArchive.passphrase && candArchive.cliMember) {
      const refPipeCand = mustExec(
        exec,
        refBinaries.bsdunzip,
        ['-P', candArchive.passphrase, '-p', candArchive.path, candArchive.cliMember],
        {
          label: `C bsdunzip on Rust ${candArchive.label}`,
          caseId: scenarioId,
          phaseId: `c-bsdunzip-on-rust-${candArchive.label}`,
        },
      );
      const candPipeRef = mustExec(
        exec,
        candBinaries.bsdunzip,
        ['-P', candArchive.passphrase, '-p', refArchive.path, candArchive.cliMember],
        {
          label: `Rust bsdunzip on C ${candArchive.label}`,
          caseId: scenarioId,
          phaseId: `rust-bsdunzip-on-c-${candArchive.label}`,
        },
      );
      if (asUtf8(refPipeCand.stdout) !== asUtf8(candPipeRef.stdout)) {
        throw new MismatchError(`Bidirectional bsdunzip -P -p mismatch on ${candArchive.label}`, {
          caseId: scenarioId,
          phaseId: `cli-bsdunzip-interop-${candArchive.label}`,
        });
      }
      checks += 1;
    }
  }

  return checks;
}
