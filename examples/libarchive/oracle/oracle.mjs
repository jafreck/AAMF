#!/usr/bin/env node
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  Mismatch,
  SetupError,
  assertNoCrash,
  auditCandidateWorkspace,
  canonicalJson,
  decodeUuencode,
  defaultExec,
  executableExists,
  fileExists,
  firstDiff,
  formatMismatchEnvelope,
  isNonEmptyString,
  makeWritableRecursive,
  resolveCandidateBinary,
  sha256,
  snapshotDirectory,
} from './lib.mjs';
import {
  CURATED_UPSTREAM_UU_FIXTURES,
  PINNED_REFERENCE,
  SCENARIO_CATALOG,
  buildCoverageSummary,
  buildSyntheticFixtures,
  buildTarStream,
  buildUnitsMap,
  fixtureDigestTable,
  serializeCreateSpec,
  serializeMatchSpec,
  validateManifest,
} from './scenarios.mjs';
import { validateArchiveBytes } from './validators.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const REQUIRED_BINARIES = ['bsdtar', 'bsdcpio', 'bsdcat', 'bsdunzip', 'libarchive-probe'];
const REQUIRED_REFERENCE_LIBS = ['zlib', 'bz2lib', 'liblzma', 'libzstd', 'liblz4'];
const UPSTREAM_UU_LIMIT = 80;
const UPSTREAM_UU_PER_PREFIX = 5;

const FLAGS = {
  source: { type: 'string' },
  baseline: { type: 'string' },
  target: { type: 'string' },
  profile: { type: 'string' },
  'reference-dir': { type: 'string' },
  'ref-cache-dir': { type: 'string' },
  case: { type: 'string' },
  unit: { type: 'string' },
  package: { type: 'string' },
  'unit-path': { type: 'string' },
  'skip-upstream-uu': { type: 'boolean' },
  help: { type: 'boolean' },
};

function usage() {
  return [
    'oracle.mjs <capture|verify|differential|unit> [options]',
    '  capture --source <dir> --baseline <dir> [--reference-dir <dir>] [--ref-cache-dir <dir>] [--skip-upstream-uu]',
    '  verify --target <dir> --baseline <dir> [--case <id>] [--profile <debug|release>]',
    '  differential --target <dir> --baseline <dir> [--case <id>] [--profile <debug|release>] [--reference-dir <dir>] [--ref-cache-dir <dir>]',
    '  unit --unit <id> --target <dir> --baseline <dir> [--profile <debug|release>]',
  ].join('\n');
}

function requireOption(value, name) {
  if (!isNonEmptyString(value)) throw new SetupError(`Missing required option: --${name}`);
  return value;
}

async function readRequiredCandidateOutput(filePath, label, caseId, phaseId) {
  if (!await fileExists(filePath)) {
    throw new Mismatch(`${label} did not produce expected output file ${filePath}`, { caseId, phaseId });
  }
  return readFile(filePath);
}

function normalizeInspectResult(parsed) {
  const entries = (parsed.entries ?? []).map(entry => ({
    pathname: entry.pathname,
    filetype: entry.filetype,
    mode: entry.mode,
    size: entry.size,
    uid: entry.uid,
    gid: entry.gid,
    uname: entry.uname,
    gname: entry.gname,
    mtime: entry.mtime,
    mtime_nsec: entry.mtime_nsec ?? 0,
    symlink: entry.symlink ?? null,
    hardlink: entry.hardlink ?? null,
    rdevmajor: entry.rdevmajor ?? 0,
    rdevminor: entry.rdevminor ?? 0,
    is_encrypted: Boolean(entry.is_encrypted),
    fflags: entry.fflags ?? null,
    acl: entry.acl ?? null,
    acl_default: entry.acl_default ?? null,
    xattrs: [...(entry.xattrs ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    sparse: entry.sparse ?? [],
    data_bytes: entry.data_bytes ?? null,
    sha256: entry.sha256 ?? null,
  }));
  const warnings = Array.isArray(parsed.warnings) ? parsed.warnings : [];
  return {
    status: parsed.status,
    format: parsed.format ?? null,
    filters: parsed.filters ?? [],
    warning_count: parsed.warning_count ?? warnings.length,
    warnings_present: (parsed.warning_count ?? warnings.length) > 0,
    entries,
  };
}

function normalizeReadDiskEntries(entries) {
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
        has_owner_ids: typeof entry.uid === 'number' && typeof entry.gid === 'number',
        has_owner_names: isNonEmptyString(entry.uname) && isNonEmptyString(entry.gname),
        mtime: isDir ? null : (entry.mtime ?? null),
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

function parseJsonOutput(result, label, caseId, phaseId) {
  assertNoCrash(result, label, caseId, phaseId);
  const trimmed = String(result.stdout).trim();
  if (!trimmed) {
    throw new Mismatch(`${label} produced empty output (exit ${result.status}): ${String(result.stderr).slice(0, 300)}`, { caseId, phaseId });
  }
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    throw new Mismatch(`${label} emitted invalid JSON (${error.message}): ${trimmed.slice(0, 300)}`, { caseId, phaseId });
  }
}

async function resolveBinariesFromDir(dir) {
  const resolved = {};
  for (const name of REQUIRED_BINARIES) {
    const binPath = join(dir, name);
    if (!await executableExists(binPath)) {
      throw new SetupError(`Missing required binary ${name} in ${dir}`);
    }
    resolved[name] = binPath;
  }
  return resolved;
}

async function resolveCandidateBinaries(target, env = process.env, profile = null) {
  if (profile && profile !== 'debug' && profile !== 'release') {
    throw new SetupError(`Unsupported cargo profile: ${profile}`);
  }
  const resolved = {};
  for (const name of REQUIRED_BINARIES) {
    resolved[name] = await resolveCandidateBinary(target, name, env, profile);
  }
  return resolved;
}

async function locateExecutable(root, name) {
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop();
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.name === name && await executableExists(full)) return full;
    }
  }
  return null;
}

function cmakeEscape(value) {
  return value.replace(/\\/g, '/').replace(/"/g, '\\"');
}

async function loadCachedBinaries(cacheDir) {
  const indexPath = join(cacheDir, 'bins.json');
  if (!await fileExists(indexPath)) return null;
  try {
    const parsed = JSON.parse(await readFile(indexPath, 'utf8'));
    const binaries = {};
    for (const name of REQUIRED_BINARIES) {
      if (!isNonEmptyString(parsed[name]) || !await executableExists(parsed[name])) return null;
      binaries[name] = parsed[name];
    }
    return binaries;
  } catch {
    return null;
  }
}

export async function buildReferenceBinaries(sourceDir, exec, options = {}) {
  const probeSrc = join(here, 'c', 'probe.c');
  const probeBytes = await readFile(probeSrc);
  const resolvedSource = resolve(sourceDir);
  const cacheKey = sha256(`${resolvedSource}\0${sha256(probeBytes)}`).slice(0, 16);
  const env = options.env ?? process.env;
  const explicitCacheBase = options.cacheDir ?? env.RAA_LIBARCHIVE_REF_CACHE ?? env.AAMF_LIBARCHIVE_REF_CACHE;
  const defaultRepoCache = join(here, '.ref-build', cacheKey);
  const tmpFallbackCache = join(tmpdir(), `libarchive-ref-cache-${cacheKey}`);
  const readCandidates = explicitCacheBase
    ? [join(resolve(explicitCacheBase), cacheKey)]
    : [defaultRepoCache, tmpFallbackCache];

  for (const candidateDir of readCandidates) {
    const cached = await loadCachedBinaries(candidateDir);
    if (cached) {
      return {
        binaries: cached,
        cached: true,
        cleanup: async () => {},
      };
    }
  }

  let cacheDir = explicitCacheBase ? join(resolve(explicitCacheBase), cacheKey) : defaultRepoCache;
  if (!explicitCacheBase) {
    try {
      await mkdir(join(cacheDir, 'wrapper'), { recursive: true });
    } catch {
      cacheDir = tmpFallbackCache;
    }
  }

  const wrapperSrc = join(cacheDir, 'wrapper');
  const cmakeBuild = join(cacheDir, 'build');
  await mkdir(wrapperSrc, { recursive: true });
  const cmakeLists = [
    'cmake_minimum_required(VERSION 3.16)',
    'project(libarchive_oracle_ref C)',
    'set(CMAKE_C_STANDARD 99)',
    'set(ENABLE_TEST OFF CACHE BOOL "" FORCE)',
    'set(ENABLE_WERROR OFF CACHE BOOL "" FORCE)',
    'set(ENABLE_INSTALL OFF CACHE BOOL "" FORCE)',
    'set(ENABLE_ACL OFF CACHE BOOL "" FORCE)',
    'set(ENABLE_TAR ON CACHE BOOL "" FORCE)',
    'set(ENABLE_CPIO ON CACHE BOOL "" FORCE)',
    'set(ENABLE_CAT ON CACHE BOOL "" FORCE)',
    'set(ENABLE_UNZIP ON CACHE BOOL "" FORCE)',
    `add_subdirectory("${cmakeEscape(resolvedSource)}" libarchive_sub)`,
    `add_executable(libarchive-probe "${cmakeEscape(probeSrc)}")`,
    'target_compile_definitions(libarchive-probe PRIVATE _POSIX_C_SOURCE=200809L)',
    `target_include_directories(libarchive-probe PRIVATE "${cmakeEscape(join(resolvedSource, 'libarchive'))}" "\${CMAKE_BINARY_DIR}/libarchive_sub")`,
    'target_link_libraries(libarchive-probe PRIVATE archive_static)',
    '',
  ].join('\n');
  await writeFile(join(wrapperSrc, 'CMakeLists.txt'), cmakeLists, 'utf8');

  const setupOpts = { isSetup: true, timeoutMs: 600_000 };
  const configure = exec('cmake', ['-S', wrapperSrc, '-B', cmakeBuild, '-DCMAKE_BUILD_TYPE=Release'], setupOpts);
  if (configure.status !== 0) {
    await rm(cacheDir, { recursive: true, force: true });
    throw new SetupError(`CMake configure failed for reference libarchive:\n${configure.stderr}\n${configure.stdout}`);
  }
  const built = exec('cmake', [
    '--build', cmakeBuild,
    '--target', 'bsdtar', 'bsdcpio', 'bsdcat', 'bsdunzip', 'libarchive-probe',
    '--parallel',
  ], setupOpts);
  if (built.status !== 0) {
    await rm(cacheDir, { recursive: true, force: true });
    throw new SetupError(`CMake build failed for reference libarchive:\n${built.stderr}\n${built.stdout}`);
  }
  const binaries = {};
  for (const name of REQUIRED_BINARIES) {
    const found = await locateExecutable(cmakeBuild, name);
    if (!found) {
      await rm(cacheDir, { recursive: true, force: true });
      throw new SetupError(`Reference CMake build did not produce ${name} under ${cmakeBuild}`);
    }
    binaries[name] = found;
  }
  const tmpIndex = join(cacheDir, `bins-${process.pid}.json`);
  await writeFile(tmpIndex, `${JSON.stringify(binaries, null, 2)}\n`, 'utf8');
  await rename(tmpIndex, join(cacheDir, 'bins.json'));
  return {
    binaries,
    cached: false,
    cleanup: async () => {},
  };
}

export function verifyReferenceIdentity(versionParsed, sourceDir, exec) {
  const versionText = String(versionParsed.version ?? '');
  if (!versionText.includes(PINNED_REFERENCE.version)) {
    throw new SetupError(
      `Reference libarchive version mismatch: expected ${PINNED_REFERENCE.version}, got ${JSON.stringify(versionText)}`,
    );
  }
  if (!isNonEmptyString(versionParsed.details)) {
    throw new SetupError('Reference C libarchive probe did not report version details');
  }
  const lower = versionParsed.details.toLowerCase();
  const missing = REQUIRED_REFERENCE_LIBS.filter(lib => !lower.includes(lib));
  if (missing.length > 0) {
    throw new SetupError(
      `Reference C libarchive build is missing required native libraries (${missing.join(', ')}): ${versionParsed.details}`,
    );
  }
  if (sourceDir) {
    const head = exec('git', ['-C', sourceDir, 'rev-parse', 'HEAD'], { isSetup: true });
    if (head.status === 0) {
      const actual = String(head.stdout).trim();
      if (actual && actual !== PINNED_REFERENCE.commit) {
        throw new SetupError(
          `Reference source commit mismatch: expected ${PINNED_REFERENCE.commit}, got ${actual}`,
        );
      }
    }
  }
}

export async function collectUpstreamUuFixtures(sourceDir) {
  const testDir = join(sourceDir, 'libarchive', 'test');
  if (!await fileExists(testDir)) return {};
  const entries = (await readdir(testDir)).filter(name => name.endsWith('.uu')).sort();
  const entrySet = new Set(entries);
  const selected = [];
  const seen = new Set();

  for (const curated of CURATED_UPSTREAM_UU_FIXTURES) {
    if (selected.length >= UPSTREAM_UU_LIMIT) break;
    if (!entrySet.has(curated) || seen.has(curated)) continue;
    seen.add(curated);
    selected.push(curated);
  }

  const priorityPrefixes = [
    'test_read_format_rar5',
    'test_read_format_rar_',
    'test_read_format_cab',
    'test_read_format_lha',
    'test_read_format_7zip',
    'test_read_format_iso',
    'test_read_format_xar',
    'test_read_format_zip',
    'test_read_format_warc',
    'test_read_format_cpio',
    'test_read_format_tar',
    'test_read_format_mtree',
    'test_read_format_ar',
    'test_read_filter_rpm',
    'test_read_filter_lzop',
    'test_read_filter_lzip',
  ];
  const buckets = priorityPrefixes.map(prefix =>
    entries.filter(name => name.startsWith(prefix) && !seen.has(name)).slice(0, UPSTREAM_UU_PER_PREFIX));
  for (let round = 0; round < UPSTREAM_UU_PER_PREFIX && selected.length < UPSTREAM_UU_LIMIT; round += 1) {
    for (const bucket of buckets) {
      if (selected.length >= UPSTREAM_UU_LIMIT) break;
      const name = bucket[round];
      if (!name || seen.has(name)) continue;
      seen.add(name);
      selected.push(name);
    }
  }
  const decoded = {};
  for (const name of selected) {
    const raw = await readFile(join(testDir, name), 'utf8');
    try {
      decoded[`upstream/${name.slice(0, -3)}`] = decodeUuencode(raw);
    } catch (error) {
      throw new SetupError(`Failed to decode upstream fixture ${name}: ${error.message}`);
    }
  }
  return decoded;
}

function runProbeInspect(probeBin, archivePath, options, exec, caseId, phaseId) {
  const args = ['inspect'];
  if (options.raw) args.push('--raw');
  if (options.skipData) args.push('--skip-data');
  if (options.noSeek) args.push('--no-seek');
  if (options.chunkSize !== undefined) args.push('--chunk-size', String(options.chunkSize));
  if (options.maxExpandBytes !== undefined) args.push('--max-expand-bytes', String(options.maxExpandBytes));
  for (const pass of options.passphrases ?? []) args.push('--passphrase', pass);
  for (const opt of options.options ?? []) args.push('--option', opt);
  args.push(archivePath);
  const result = exec(probeBin, args);
  return { result, parsed: parseJsonOutput(result, `libarchive-probe inspect (${archivePath})`, caseId, phaseId) };
}

async function runScenario(scenario, binaries, fixturesDir, workDir, exec, mode) {
  const caseId = scenario.id;
  if (scenario.kind === 'probe-create-inspect') {
    const skipDataFormats = new Set(scenario.skipDataFormats ?? []);
    const inspectOptionsByFormat = scenario.inspectOptionsByFormat ?? {};
    const results = {};

    const tasks = [];
    if (scenario.variantSpecs) {
      for (const [name, spec] of Object.entries(scenario.variantSpecs)) {
        tasks.push({ key: name, format: spec.format, spec, validatorOptions: scenario.validatorOptions ?? {} });
      }
    } else if (scenario.optionVariants) {
      for (const item of scenario.optionVariants) {
        const spec = { ...scenario.spec, options: [...(scenario.spec.options ?? []), ...item.options] };
        tasks.push({ key: item.name, format: spec.format, spec, validatorOptions: item.validatorOptions ?? {} });
      }
    } else {
      const variants = scenario.variants ?? [scenario.spec.format];
      for (const variant of variants) {
        tasks.push({
          key: variant,
          format: variant,
          spec: { ...scenario.spec, format: variant },
          validatorOptions: scenario.validatorOptions ?? {},
        });
      }
    }

    for (const task of tasks) {
      const specPath = join(workDir, `${caseId}.${task.key}.spec`);
      const outPath = join(workDir, `${caseId}.${task.key}.archive`);
      await writeFile(specPath, serializeCreateSpec(task.spec), 'utf8');
      const created = exec(binaries['libarchive-probe'], ['create', '--spec', specPath, '--output', outPath]);
      assertNoCrash(created, `libarchive-probe create (${task.key})`, caseId, `create-${task.key}`);
      if (created.status !== 0) {
        throw new Mismatch(`create failed for ${task.key} (exit ${created.status}): ${created.stderr}`, { caseId, phaseId: `create-${task.key}` });
      }
      const archiveBytes = await readRequiredCandidateOutput(outPath, `libarchive-probe create (${task.key})`, caseId, `create-${task.key}`);
      validateArchiveBytes(archiveBytes, task.format, task.spec.filters ?? [], caseId, `validate-${task.key}`, task.validatorOptions);
      if (scenario.wrongPassphrase) {
        const denied = runProbeInspect(binaries['libarchive-probe'], outPath, { passphrases: [scenario.wrongPassphrase] }, exec, caseId, `wrong-pass-${task.key}`);
        if (denied.result.status === 0 && denied.parsed.status === 'ok') {
          throw new Mismatch(`Encrypted archive ${task.key} accepted wrong passphrase`, { caseId, phaseId: `wrong-pass-${task.key}` });
        }
      }
      const inspectOpts = {
        passphrases: scenario.passphrase ? [scenario.passphrase] : [],
        skipData: skipDataFormats.has(task.format),
        options: inspectOptionsByFormat[task.format] ?? [],
      };
      const inspected = runProbeInspect(binaries['libarchive-probe'], outPath, inspectOpts, exec, caseId, `inspect-${task.key}`);
      if (inspected.result.status !== 0 || inspected.parsed.status !== 'ok') {
        throw new Mismatch(`inspect failed on created ${task.key}: ${inspected.parsed.error ?? inspected.result.stderr}`, { caseId, phaseId: `inspect-${task.key}` });
      }
      results[task.key] = {
        inspected: normalizeInspectResult(inspected.parsed),
        archivePath: mode === 'differential' ? outPath : undefined,
        specPath: mode === 'differential' ? specPath : undefined,
        inspectOpts: mode === 'differential' ? inspectOpts : undefined,
      };
    }

    if (scenario.fixtures) {
      const fixtureSkip = new Set(scenario.fixtureSkipData ?? []);
      const fixtureOpts = scenario.fixtureOptions ?? {};
      for (const fixtureName of scenario.fixtures) {
        const fixturePath = join(fixturesDir, fixtureName);
        const inspected = runProbeInspect(
          binaries['libarchive-probe'],
          fixturePath,
          { skipData: fixtureSkip.has(fixtureName), options: fixtureOpts[fixtureName] ?? [] },
          exec,
          caseId,
          `fixture-${fixtureName}`,
        );
        results[`fixture:${fixtureName}`] = normalizeInspectResult(inspected.parsed);
      }
    }
    return results;
  }

  if (scenario.kind === 'probe-create-validate') {
    const results = {};
    for (const [key, spec] of Object.entries(scenario.variantSpecs)) {
      const specPath = join(workDir, `${caseId}.${key}.spec`);
      const out1 = join(workDir, `${caseId}.${key}-1.out`);
      const out2 = join(workDir, `${caseId}.${key}-2.out`);
      await writeFile(specPath, serializeCreateSpec(spec), 'utf8');
      for (const outPath of [out1, out2]) {
        const created = exec(binaries['libarchive-probe'], ['create', '--spec', specPath, '--output', outPath]);
        assertNoCrash(created, `libarchive-probe create (${key})`, caseId, `create-${key}`);
        if (created.status !== 0) {
          throw new Mismatch(`create failed for ${key} (exit ${created.status}): ${created.stderr}`, { caseId, phaseId: `create-${key}` });
        }
      }
      const b1 = await readRequiredCandidateOutput(out1, `libarchive-probe create (${key})`, caseId, `create-${key}`);
      const b2 = await readRequiredCandidateOutput(out2, `libarchive-probe create (${key})`, caseId, `create-${key}`);
      if (!b1.equals(b2)) {
        throw new Mismatch(`Non-deterministic write-only output for ${key}`, { caseId, phaseId: `determinism-${key}` });
      }
      validateArchiveBytes(b1, spec.format, spec.filters ?? [], caseId, `validate-${key}`);
      const text = b1.toString('utf8');
      for (const entry of spec.entries) {
        if (!text.includes(entry.pathname)) {
          throw new Mismatch(`Write-only ${key} archive omitted entry ${entry.pathname}`, { caseId, phaseId: `content-${key}` });
        }
      }
      results[key] = { valid: true, deterministic: true, entries: spec.entries.map(e => e.pathname) };
    }
    return results;
  }

  if (scenario.kind === 'probe-inspect-fixture') {
    const names = scenario.fixtures ?? [scenario.fixture];
    const rawSet = new Set(scenario.rawFixtures ?? (scenario.raw ? names : []));
    const fixtureOpts = scenario.fixtureOptions ?? {};
    const results = {};
    for (const name of names) {
      const fixturePath = join(fixturesDir, name);
      const opts = { raw: rawSet.has(name), options: fixtureOpts[name] ?? [] };
      const inspected = runProbeInspect(binaries['libarchive-probe'], fixturePath, opts, exec, caseId, name);
      const normalized = normalizeInspectResult(inspected.parsed);
      if (scenario.compareNoSeek) {
        const streamed = runProbeInspect(binaries['libarchive-probe'], fixturePath, { ...opts, noSeek: true }, exec, caseId, `${name}-noseek`);
        const streamedNorm = normalizeInspectResult(streamed.parsed);
        const diff = firstDiff(normalized, streamedNorm);
        if (diff) {
          throw new Mismatch(`Streaming (--no-seek) diverged from seeking on ${name}: ${diff}`, { caseId, phaseId: `${name}-noseek` });
        }
      }
      results[name] = { exitCode: inspected.result.status, inspected: normalized };
    }
    return results;
  }

  if (scenario.kind === 'upstream-uu-corpus') {
    const upstreamDir = join(fixturesDir, 'upstream');
    if (!await fileExists(upstreamDir)) return { count: 0, results: {} };
    const files = (await readdir(upstreamDir)).sort();
    const results = {};
    for (const name of files) {
      const full = join(upstreamDir, name);
      const inspected = runProbeInspect(binaries['libarchive-probe'], full, {}, exec, caseId, name);
      results[name] = {
        exitCode: inspected.result.status,
        inspected: normalizeInspectResult(inspected.parsed),
      };
    }
    return { count: files.length, results };
  }

  if (scenario.kind === 'probe-streaming-chunks') {
    const results = {};
    for (const fixtureName of scenario.fixtures) {
      const fixturePath = join(fixturesDir, fixtureName);
      const baselineRun = runProbeInspect(binaries['libarchive-probe'], fixturePath, { chunkSize: 16384 }, exec, caseId, `${fixtureName}-16384`);
      const baselineNorm = normalizeInspectResult(baselineRun.parsed);
      for (const chunkSize of scenario.chunkSizes) {
        const chunked = runProbeInspect(binaries['libarchive-probe'], fixturePath, { chunkSize }, exec, caseId, `${fixtureName}-chunk-${chunkSize}`);
        const chunkNorm = normalizeInspectResult(chunked.parsed);
        const diff = firstDiff(baselineNorm, chunkNorm);
        if (diff) {
          throw new Mismatch(`Chunk size ${chunkSize} diverged from 16384 on ${fixtureName}: ${diff}`, { caseId, phaseId: `${fixtureName}-chunk-${chunkSize}` });
        }
      }
      const skipped = runProbeInspect(binaries['libarchive-probe'], fixturePath, { chunkSize: 7, skipData: true }, exec, caseId, `${fixtureName}-skip`);
      const skipNorm = normalizeInspectResult(skipped.parsed);
      const skipDiff = firstDiff(baselineNorm.entries.map(e => e.pathname), skipNorm.entries.map(e => e.pathname));
      if (skipDiff) {
        throw new Mismatch(`archive_read_data_skip altered entry stream on ${fixtureName}: ${skipDiff}`, { caseId, phaseId: `${fixtureName}-skip` });
      }
      results[fixtureName] = { entryCount: baselineNorm.entries.length, inspected: baselineNorm };
    }
    return results;
  }

  if (scenario.kind === 'probe-streaming-bounded') {
    const streamPath = join(fixturesDir, scenario.streamFixture);
    const baselineRun = runProbeInspect(binaries['libarchive-probe'], streamPath, { chunkSize: 16384 }, exec, caseId, 'large-16384');
    if (baselineRun.result.status !== 0 || baselineRun.parsed.status !== 'ok') {
      throw new Mismatch(`Large stream inspect failed: ${baselineRun.parsed.error ?? baselineRun.result.stderr}`, { caseId, phaseId: 'large-16384' });
    }
    const baselineNorm = normalizeInspectResult(baselineRun.parsed);
    for (const chunkSize of scenario.chunkSizes) {
      const chunked = runProbeInspect(binaries['libarchive-probe'], streamPath, { chunkSize }, exec, caseId, `large-chunk-${chunkSize}`);
      const diff = firstDiff(baselineNorm, normalizeInspectResult(chunked.parsed));
      if (diff) {
        throw new Mismatch(`Large stream chunk size ${chunkSize} diverged: ${diff}`, { caseId, phaseId: `large-chunk-${chunkSize}` });
      }
    }
    const skipped = runProbeInspect(binaries['libarchive-probe'], streamPath, { chunkSize: 513, skipData: true }, exec, caseId, 'large-skip');
    const skipDiff = firstDiff(baselineNorm.entries.map(e => e.pathname), normalizeInspectResult(skipped.parsed).entries.map(e => e.pathname));
    if (skipDiff) {
      throw new Mismatch(`Large stream skip diverged: ${skipDiff}`, { caseId, phaseId: 'large-skip' });
    }
    const bombList = scenario.bombFixtures ?? [scenario.bombFixture];
    const bombRejected = {};
    for (const bombName of bombList) {
      const bombPath = join(fixturesDir, bombName);
      const bomb = runProbeInspect(
        binaries['libarchive-probe'],
        bombPath,
        { maxExpandBytes: scenario.maxExpandBytes },
        exec,
        caseId,
        `bomb-cap-${bombName}`,
      );
      if (bomb.result.status === 0 && bomb.parsed.status === 'ok') {
        throw new Mismatch(`High-ratio decompression bomb ${bombName} exceeded maxExpandBytes without error`, {
          caseId,
          phaseId: `bomb-cap-${bombName}`,
        });
      }
      bombRejected[bombName] = true;
    }
    return {
      stream: baselineNorm,
      bombRejected,
    };
  }

  if (scenario.kind === 'probe-extract-normal') {
    const dest = join(workDir, 'normal-extract');
    await mkdir(dest, { recursive: true });
    const fixturePath = join(fixturesDir, scenario.fixture);
    const res = exec(binaries['libarchive-probe'], [
      'extract',
      '--input', fixturePath,
      '--dest', dest,
      '--flags', 'time,perm,sparse,secure_nodotdot,secure_symlinks,secure_noabsolutepaths',
    ]);
    const parsed = parseJsonOutput(res, 'probe extract normal', caseId, 'extract-normal');
    if (res.status !== 0 || parsed.status !== 'ok') {
      throw new Mismatch(`Normal disk extraction failed (exit ${res.status}): ${JSON.stringify(parsed.errors ?? [])}`, { caseId, phaseId: 'extract-normal' });
    }
    const extractedTree = await snapshotDirectory(dest, { includeMtime: true });
    const roDirPath = join(dest, 'ro-dir');
    if (await fileExists(roDirPath)) await chmod(roDirPath, 0o755);

    const execFile = join(dest, 'exec.sh');
    if (!await fileExists(execFile)) {
      throw new Mismatch('Normal extraction did not materialize exec.sh', { caseId, phaseId: 'extract-normal' });
    }
    await writeFile(execFile, 'sentinel-keep-existing\n');
    const noOver = exec(binaries['libarchive-probe'], [
      'extract',
      '--input', fixturePath,
      '--dest', dest,
      '--flags', 'no_overwrite,secure_nodotdot,secure_symlinks,secure_noabsolutepaths',
    ]);
    assertNoCrash(noOver, 'probe extract no_overwrite', caseId, 'no-overwrite');
    if (await fileExists(roDirPath)) await chmod(roDirPath, 0o755);
    const keptText = await readFile(execFile, 'utf8');
    if (keptText !== 'sentinel-keep-existing\n') {
      throw new Mismatch('archive_write_disk no_overwrite overwrote existing file', { caseId, phaseId: 'no-overwrite' });
    }

    const unlinkRes = exec(binaries['libarchive-probe'], [
      'extract',
      '--input', fixturePath,
      '--dest', dest,
      '--flags', 'unlink,perm,secure_nodotdot,secure_symlinks,secure_noabsolutepaths',
    ]);
    const unlinkParsed = parseJsonOutput(unlinkRes, 'probe extract unlink', caseId, 'unlink');
    if (await fileExists(roDirPath)) await chmod(roDirPath, 0o755);
    if (unlinkRes.status !== 0 || unlinkParsed.status !== 'ok') {
      throw new Mismatch(`archive_write_disk unlink failed: ${JSON.stringify(unlinkParsed.errors ?? [])}`, { caseId, phaseId: 'unlink' });
    }
    const replacedText = await readFile(execFile, 'utf8');
    if (replacedText === 'sentinel-keep-existing\n') {
      throw new Mismatch('archive_write_disk unlink did not replace existing file', { caseId, phaseId: 'unlink' });
    }

    await writeFile(execFile, 'newer-sentinel-preserve\n');
    await utimes(execFile, 1700000900, 1700000900);
    const emptyFile = join(dest, 'empty.bin');
    await writeFile(emptyFile, 'older-sentinel-replace\n');
    await utimes(emptyFile, 1600000000, 1600000000);
    const noOverNewer = exec(binaries['libarchive-probe'], [
      'extract',
      '--input', fixturePath,
      '--dest', dest,
      '--flags', 'no_overwrite_newer,time,perm,secure_nodotdot,secure_symlinks,secure_noabsolutepaths',
    ]);
    assertNoCrash(noOverNewer, 'probe extract no_overwrite_newer', caseId, 'no-overwrite-newer');
    if (await fileExists(roDirPath)) await chmod(roDirPath, 0o755);
    if (await readFile(execFile, 'utf8') !== 'newer-sentinel-preserve\n') {
      throw new Mismatch('archive_write_disk no_overwrite_newer overwrote a newer existing file', { caseId, phaseId: 'no-overwrite-newer' });
    }
    if ((await readFile(emptyFile)).length !== 0) {
      throw new Mismatch('archive_write_disk no_overwrite_newer failed to overwrite an older existing file', { caseId, phaseId: 'no-overwrite-newer' });
    }

    return {
      extracted: parsed.extracted,
      tree: extractedTree,
      noOverwritePreserved: true,
      noOverwriteNewerVerified: true,
      unlinkReplacedSha256: sha256(replacedText),
    };
  }

  if (scenario.kind === 'probe-linkresolver-readdisk') {
    const linkSpecPath = join(workDir, 'links.tsv');
    const linkSpec = [
      'a.txt\t1\t100\t2\t12',
      'b.txt\t1\t100\t2\t12',
      'solo.txt\t1\t200\t1\t5',
      '',
    ].join('\n');
    await writeFile(linkSpecPath, linkSpec, 'utf8');
    const tarRes = exec(binaries['libarchive-probe'], ['linkresolver', '--format', 'tar', '--spec', linkSpecPath]);
    const tarParsed = parseJsonOutput(tarRes, 'linkresolver tar', caseId, 'linkresolver-tar');
    if (tarRes.status !== 0) throw new Mismatch(`linkresolver tar exited ${tarRes.status}`, { caseId, phaseId: 'linkresolver-tar' });

    const newcRes = exec(binaries['libarchive-probe'], ['linkresolver', '--format', 'newc', '--spec', linkSpecPath]);
    const newcParsed = parseJsonOutput(newcRes, 'linkresolver newc', caseId, 'linkresolver-newc');
    if (newcRes.status !== 0) throw new Mismatch(`linkresolver newc exited ${newcRes.status}`, { caseId, phaseId: 'linkresolver-newc' });

    const diskTree = join(workDir, 'disk-tree');
    await mkdir(join(diskTree, 'sub'), { recursive: true });
    await writeFile(join(diskTree, 'orig.txt'), 'disk-file-body\n');
    await chmod(join(diskTree, 'orig.txt'), 0o640);
    await utimes(join(diskTree, 'orig.txt'), 1700000100, 1700000100);
    await link(join(diskTree, 'orig.txt'), join(diskTree, 'hard.txt'));
    await symlink('orig.txt', join(diskTree, 'sym.txt'));
    await writeFile(join(diskTree, 'sub', 'child.txt'), 'child-body\n');
    await chmod(join(diskTree, 'sub', 'child.txt'), 0o755);
    await utimes(join(diskTree, 'sub', 'child.txt'), 1700000200, 1700000200);

    const physRes = exec(binaries['libarchive-probe'], ['read-disk', '--physical', '--path', diskTree]);
    const physParsed = parseJsonOutput(physRes, 'read-disk physical', caseId, 'read-disk-physical');
    if (physRes.status !== 0) throw new Mismatch(`read-disk physical exited ${physRes.status}`, { caseId, phaseId: 'read-disk-physical' });

    const logRes = exec(binaries['libarchive-probe'], ['read-disk', '--logical', '--path', diskTree]);
    const logParsed = parseJsonOutput(logRes, 'read-disk logical', caseId, 'read-disk-logical');
    if (logRes.status !== 0) throw new Mismatch(`read-disk logical exited ${logRes.status}`, { caseId, phaseId: 'read-disk-logical' });

    return {
      tarLinks: tarParsed.entries,
      newcLinks: newcParsed.entries,
      diskPhysical: normalizeReadDiskEntries(physParsed.entries),
      diskLogical: normalizeReadDiskEntries(logParsed.entries),
    };
  }

  if (scenario.kind === 'probe-match') {
    const specPath = join(workDir, `${caseId}.match`);
    await writeFile(specPath, serializeMatchSpec(scenario.matchSpec), 'utf8');
    const result = exec(binaries['libarchive-probe'], ['match', '--spec', specPath, '--input', join(fixturesDir, scenario.fixture)]);
    const parsed = parseJsonOutput(result, 'libarchive-probe match', caseId, 'match');
    if (result.status !== 0) throw new Mismatch(`match exited ${result.status}: ${result.stderr}`, { caseId, phaseId: 'match' });
    return {
      matched: parsed.matched,
      excluded: parsed.excluded,
      unmatched_inclusions: parsed.unmatched_inclusions,
    };
  }

  if (scenario.kind === 'cli-bsdtar') {
    const srcTree = join(workDir, 'bsdtar-src');
    await mkdir(join(srcTree, 'sub'), { recursive: true });
    await writeFile(join(srcTree, 'root.txt'), 'bsdtar-root-content\n');
    await writeFile(join(srcTree, 'sub', 'keep.txt'), 'bsdtar-keep-content\n');
    await writeFile(join(srcTree, 'sub', 'skip.tmp'), 'bsdtar-skip-content\n');

    const tarGz = join(workDir, 'out.tar.gz');
    const createRes = exec(binaries.bsdtar, [
      '-czf', tarGz,
      '--format', 'pax',
      '--numeric-owner',
      '--uid', '1000',
      '--gid', '1000',
      '--mtime', '@1700000000',
      '--exclude', '*.tmp',
      '-C', srcTree,
      '.',
    ]);
    assertNoCrash(createRes, 'bsdtar -czf', caseId, 'create');
    if (createRes.status !== 0) throw new Mismatch(`bsdtar create failed: ${createRes.stderr}`, { caseId, phaseId: 'create' });
    const tarGzBytes = await readRequiredCandidateOutput(tarGz, 'bsdtar -czf', caseId, 'create');
    validateArchiveBytes(tarGzBytes, 'pax', ['gzip'], caseId, 'validate-targz');

    const listRes = exec(binaries.bsdtar, ['-tf', tarGz]);
    assertNoCrash(listRes, 'bsdtar -tf', caseId, 'list');
    if (listRes.status !== 0) throw new Mismatch(`bsdtar list failed: ${listRes.stderr}`, { caseId, phaseId: 'list' });
    const listed = listRes.stdout.split(/\r?\n/).filter(Boolean).sort();

    const verboseRes = exec(binaries.bsdtar, ['-tvf', tarGz]);
    assertNoCrash(verboseRes, 'bsdtar -tvf', caseId, 'verbose-list');
    if (verboseRes.status !== 0 || !verboseRes.stdout.includes('root.txt')) {
      throw new Mismatch(`bsdtar -tvf failed or omitted root.txt: ${verboseRes.stderr}`, { caseId, phaseId: 'verbose-list' });
    }

    const extractDir = join(workDir, 'bsdtar-extract');
    await mkdir(extractDir, { recursive: true });
    const extractRes = exec(binaries.bsdtar, ['-xf', tarGz, '-C', extractDir, '-s', '#^\\./sub#rewritten#']);
    assertNoCrash(extractRes, 'bsdtar -xf -s', caseId, 'extract-subst');
    if (extractRes.status !== 0) throw new Mismatch(`bsdtar extract failed: ${extractRes.stderr}`, { caseId, phaseId: 'extract-subst' });
    const extractedTree = await snapshotDirectory(extractDir);

    const stripDir = join(workDir, 'bsdtar-strip');
    await mkdir(stripDir, { recursive: true });
    const stripRes = exec(binaries.bsdtar, ['-xf', tarGz, '-C', stripDir, '--strip-components', '2', './sub/keep.txt']);
    assertNoCrash(stripRes, 'bsdtar --strip-components', caseId, 'strip-components');
    if (stripRes.status !== 0) throw new Mismatch(`bsdtar --strip-components failed: ${stripRes.stderr}`, { caseId, phaseId: 'strip-components' });
    const strippedTree = await snapshotDirectory(stripDir);

    const keepOldDir = join(workDir, 'bsdtar-keep-old');
    await mkdir(keepOldDir, { recursive: true });
    await writeFile(join(keepOldDir, 'root.txt'), 'preexisting-do-not-overwrite\n');
    const keepOldRes = exec(binaries.bsdtar, ['-xkf', tarGz, '-C', keepOldDir, './root.txt']);
    assertNoCrash(keepOldRes, 'bsdtar -xkf', caseId, 'keep-old');
    const keptContent = await readFile(join(keepOldDir, 'root.txt'), 'utf8');
    if (keptContent !== 'preexisting-do-not-overwrite\n') {
      throw new Mismatch('bsdtar -k overwrote existing file', { caseId, phaseId: 'keep-old' });
    }

    const filesFrom = join(workDir, 'files-from.null');
    await writeFile(filesFrom, 'root.txt\0sub/keep.txt\0');
    const autoZst = join(workDir, 'auto.tar.zst');
    const filesFromRes = exec(binaries.bsdtar, [
      '-caf', autoZst,
      '--null', '-T', filesFrom,
      '--numeric-owner', '--uid', '1000', '--gid', '1000', '--mtime', '@1700000000',
      '-C', srcTree,
    ]);
    assertNoCrash(filesFromRes, 'bsdtar -caf --null -T', caseId, 'files-from-auto');
    if (filesFromRes.status !== 0) throw new Mismatch(`bsdtar -caf -T failed: ${filesFromRes.stderr}`, { caseId, phaseId: 'files-from-auto' });
    validateArchiveBytes(await readRequiredCandidateOutput(autoZst, 'bsdtar -caf', caseId, 'files-from-auto'), 'pax', ['zstd'], caseId, 'validate-auto-zst');

    const mergedZip = join(workDir, 'merged.zip');
    const mergeRes = exec(binaries.bsdtar, ['-cf', mergedZip, '--format', 'zip', `@${tarGz}`]);
    assertNoCrash(mergeRes, 'bsdtar @archive', caseId, 'at-archive-merge');
    if (mergeRes.status !== 0) throw new Mismatch(`bsdtar @archive conversion failed: ${mergeRes.stderr}`, { caseId, phaseId: 'at-archive-merge' });
    const mergedZipBytes = await readRequiredCandidateOutput(mergedZip, 'bsdtar @archive', caseId, 'at-archive-merge');
    const mergedZipInfo = validateArchiveBytes(mergedZipBytes, 'zip', [], caseId, 'validate-merged-zip');

    const stdoutRes = exec(binaries.bsdtar, ['-xOf', tarGz, './root.txt']);
    assertNoCrash(stdoutRes, 'bsdtar -xOf', caseId, 'extract-stdout');
    if (stdoutRes.status !== 0) throw new Mismatch(`bsdtar -xOf failed: ${stdoutRes.stderr}`, { caseId, phaseId: 'extract-stdout' });

    const stdinListRes = exec(binaries.bsdtar, ['-tf', '-'], { input: tarGzBytes });
    assertNoCrash(stdinListRes, 'bsdtar -tf -', caseId, 'stdin-list');
    if (stdinListRes.status !== 0) throw new Mismatch(`bsdtar -tf - failed: ${stdinListRes.stderr}`, { caseId, phaseId: 'stdin-list' });

    const modeSrc = join(workDir, 'bsdtar-mode-src');
    await mkdir(join(modeSrc, 'mode-dir'), { recursive: true });
    await writeFile(join(modeSrc, 'mode-file.txt'), 'mode-change-test\n');
    await chmod(join(modeSrc, 'mode-file.txt'), 0o600);
    await chmod(join(modeSrc, 'mode-dir'), 0o777);
    const modeTar = join(workDir, 'mode.tar');
    const modeRes = exec(binaries.bsdtar, [
      '-cf', modeTar,
      '--format', 'pax',
      '--mode', 'a+rX,go-w',
      '--numeric-owner', '--uid', '1000', '--gid', '1000', '--mtime', '@1700000000',
      '-C', modeSrc,
      'mode-file.txt',
      'mode-dir',
    ]);
    assertNoCrash(modeRes, 'bsdtar --mode', caseId, 'mode-option');
    if (modeRes.status !== 0) throw new Mismatch(`bsdtar --mode failed: ${modeRes.stderr}`, { caseId, phaseId: 'mode-option' });
    validateArchiveBytes(await readRequiredCandidateOutput(modeTar, 'bsdtar --mode', caseId, 'mode-option'), 'pax', [], caseId, 'validate-mode-tar');
    const modeInspected = runProbeInspect(binaries['libarchive-probe'], modeTar, {}, exec, caseId, 'inspect-mode-tar');
    if (modeInspected.result.status !== 0 || modeInspected.parsed.status !== 'ok') {
      throw new Mismatch(`Failed inspecting mode.tar: ${modeInspected.parsed.error ?? modeInspected.result.stderr}`, { caseId, phaseId: 'inspect-mode-tar' });
    }
    const modeEntries = Object.fromEntries(modeInspected.parsed.entries.map(e => [e.pathname.replace(/\/$/, ''), e.mode]));
    if (modeEntries['mode-file.txt'] !== 0o644) {
      throw new Mismatch(`bsdtar --mode a+rX,go-w failed to set mode-file.txt to 0644 (got 0${(modeEntries['mode-file.txt'] ?? 0).toString(8)})`, { caseId, phaseId: 'mode-option' });
    }
    if (modeEntries['mode-dir'] !== 0o755) {
      throw new Mismatch(`bsdtar --mode a+rX,go-w failed to set mode-dir to 0755 (got 0${(modeEntries['mode-dir'] ?? 0).toString(8)})`, { caseId, phaseId: 'mode-option' });
    }

    const badModeRes = exec(binaries.bsdtar, ['-cf', join(workDir, 'badmode.tar'), '--mode', 'invalid=mode', '-C', srcTree, 'root.txt']);
    assertNoCrash(badModeRes, 'bsdtar --mode invalid', caseId, 'mode-invalid');
    if (badModeRes.status === 0) throw new Mismatch('bsdtar --mode accepted invalid mode string', { caseId, phaseId: 'mode-invalid' });

    const appendTar = join(workDir, 'append.tar');
    const appendInit = exec(binaries.bsdtar, ['-cf', appendTar, '--format', 'pax', '--numeric-owner', '--uid', '1000', '--gid', '1000', '--mtime', '@1700000000', '-C', srcTree, 'root.txt']);
    assertNoCrash(appendInit, 'bsdtar -cf append init', caseId, 'append-init');
    if (appendInit.status !== 0) throw new Mismatch(`bsdtar append init failed: ${appendInit.stderr}`, { caseId, phaseId: 'append-init' });
    const appendAdd = exec(binaries.bsdtar, ['-rf', appendTar, '--numeric-owner', '--uid', '1000', '--gid', '1000', '--mtime', '@1700000000', '-C', srcTree, 'sub/keep.txt']);
    assertNoCrash(appendAdd, 'bsdtar -rf', caseId, 'append-add');
    if (appendAdd.status !== 0) throw new Mismatch(`bsdtar -rf failed: ${appendAdd.stderr}`, { caseId, phaseId: 'append-add' });
    validateArchiveBytes(await readRequiredCandidateOutput(appendTar, 'bsdtar -rf', caseId, 'append-add'), 'pax', [], caseId, 'validate-append-tar');
    const appendList = exec(binaries.bsdtar, ['-tf', appendTar]);
    assertNoCrash(appendList, 'bsdtar -tf append', caseId, 'append-list');
    if (appendList.status !== 0) throw new Mismatch(`bsdtar -tf append failed: ${appendList.stderr}`, { caseId, phaseId: 'append-list' });
    const appendRead = exec(binaries.bsdtar, ['-xOf', appendTar, 'sub/keep.txt']);
    assertNoCrash(appendRead, 'bsdtar -xOf append', caseId, 'append-read');
    if (appendRead.status !== 0) throw new Mismatch(`bsdtar -xOf append failed: ${appendRead.stderr}`, { caseId, phaseId: 'append-read' });

    const missingRes = exec(binaries.bsdtar, ['-tf', join(workDir, 'does-not-exist.tar')]);
    assertNoCrash(missingRes, 'bsdtar missing', caseId, 'missing-file');
    if (missingRes.status === 0) throw new Mismatch('bsdtar succeeded on missing archive file', { caseId, phaseId: 'missing-file' });

    const corruptExtractDir = join(workDir, 'bsdtar-corrupt-extract');
    await mkdir(corruptExtractDir, { recursive: true });
    const corruptRes = exec(binaries.bsdtar, ['-xf', join(fixturesDir, 'malformed-truncated-gzip.tar.gz'), '-C', corruptExtractDir]);
    assertNoCrash(corruptRes, 'bsdtar corrupt extract', caseId, 'corrupt-extract');
    if (corruptRes.status === 0) throw new Mismatch('bsdtar -xf succeeded on truncated gzip archive', { caseId, phaseId: 'corrupt-extract' });

    const chainedSubstArgs = ['-tf', tarGz];
    for (let i = 0; i < 8; i += 1) chainedSubstArgs.push('-s', '/./&&&&&&&&&&/g');
    const cveBackref = exec(binaries.bsdtar, chainedSubstArgs);
    assertNoCrash(cveBackref, 'bsdtar -s CVE-2025-60753 chained backref', caseId, 'cve-2025-60753-backref');
    const cveZeroLen = exec(binaries.bsdtar, ['-tf', tarGz, '-s', '/x*/aaaaaaaaaa/g', '-s', '/x*/aaaaaaaaaa/g', '-s', '/x*/aaaaaaaaaa/g']);
    assertNoCrash(cveZeroLen, 'bsdtar -s CVE-2025-60753 zero-len', caseId, 'cve-2025-60753-zerolen');

    for (const secFixture of ['traversal-dotdot.tar', 'traversal-symlink-escape.tar', 'traversal-hardlink-escape.tar']) {
      const cliSecSandbox = join(workDir, `bsdtar-cli-sec-${secFixture.replace(/[^a-z0-9]/gi, '_')}`);
      const cliSecDest = join(cliSecSandbox, 'dest');
      await mkdir(cliSecDest, { recursive: true });
      const sentinel = join(cliSecSandbox, 'outside-sentinel.txt');
      await writeFile(sentinel, 'untouched-sentinel\n');
      const cliSecRes = exec(binaries.bsdtar, ['-xf', join(fixturesDir, secFixture), '-C', cliSecDest]);
      assertNoCrash(cliSecRes, `bsdtar ${secFixture}`, caseId, `cli-${secFixture}`);
      const cliSecEscaped = (await readdir(cliSecSandbox)).filter(name => name !== 'dest' && name !== 'outside-sentinel.txt');
      if (cliSecEscaped.length > 0 || await readFile(sentinel, 'utf8') !== 'untouched-sentinel\n' || cliSecRes.status === 0) {
        throw new Mismatch(`bsdtar -xf failed path traversal check on ${secFixture} (status=${cliSecRes.status}, escaped=${cliSecEscaped.join(',')})`, {
          caseId,
          phaseId: `cli-${secFixture}`,
        });
      }
    }

    return {
      listed,
      verboseLineCount: verboseRes.stdout.split(/\r?\n/).filter(Boolean).length,
      stdinListed: stdinListRes.stdout.split(/\r?\n/).filter(Boolean).sort(),
      appendListed: appendList.stdout.split(/\r?\n/).filter(Boolean).sort(),
      appendReadSha256: sha256(appendRead.stdout),
      modeEntries,
      cveChainedStatus: cveBackref.status,
      cveZeroLenStatus: cveZeroLen.status,
      extractedTree,
      strippedTree,
      stdoutSha256: sha256(stdoutRes.stdout),
      mergedZipEntries: mergedZipInfo.entries,
      archivePath: mode === 'differential' ? tarGz : undefined,
      mergedZipPath: mode === 'differential' ? mergedZip : undefined,
      autoZstPath: mode === 'differential' ? autoZst : undefined,
      modeTarPath: mode === 'differential' ? modeTar : undefined,
      appendTarPath: mode === 'differential' ? appendTar : undefined,
    };
  }

  if (scenario.kind === 'cli-bsdcpio') {
    const srcTree = join(workDir, 'cpio-src');
    await mkdir(join(srcTree, 'nested'), { recursive: true });
    await writeFile(join(srcTree, 'a.txt'), 'cpio-alpha\n');
    await writeFile(join(srcTree, 'nested', 'b.txt'), 'cpio-beta\n');
    await symlink('a.txt', join(srcTree, 'sym.txt'));

    const cpioOut = join(workDir, 'out.cpio');
    const createRes = exec(binaries.bsdcpio, ['-o', '-0', '-H', 'newc', '--quiet'], {
      cwd: srcTree,
      input: 'a.txt\0nested/b.txt\0sym.txt\0',
      encoding: null,
    });
    assertNoCrash(createRes, 'bsdcpio -o -0', caseId, 'copy-out');
    if (createRes.status !== 0) throw new Mismatch(`bsdcpio -o failed: ${String(createRes.stderr)}`, { caseId, phaseId: 'copy-out' });
    await writeFile(cpioOut, createRes.stdout);
    validateArchiveBytes(createRes.stdout, 'newc', [], caseId, 'validate-newc');

    const odcGzPath = join(workDir, 'out.odc.gz');
    const odcRes = exec(binaries.bsdcpio, ['-o', '-H', 'odc', '-z', '--quiet'], {
      cwd: srcTree,
      input: 'a.txt\n',
      encoding: null,
    });
    assertNoCrash(odcRes, 'bsdcpio -o -H odc -z', caseId, 'copy-out-odc-gz');
    if (odcRes.status !== 0) throw new Mismatch(`bsdcpio -H odc -z failed: ${String(odcRes.stderr)}`, { caseId, phaseId: 'copy-out-odc-gz' });
    await writeFile(odcGzPath, odcRes.stdout);
    validateArchiveBytes(odcRes.stdout, 'odc', ['gzip'], caseId, 'validate-odc-gz');

    const listRes = exec(binaries.bsdcpio, ['-it', '--quiet'], { input: createRes.stdout });
    assertNoCrash(listRes, 'bsdcpio -it', caseId, 'list');
    if (listRes.status !== 0) throw new Mismatch(`bsdcpio -it failed: ${listRes.stderr}`, { caseId, phaseId: 'list' });

    const destDir = join(workDir, 'cpio-extract');
    await mkdir(destDir, { recursive: true });
    const extractRes = exec(binaries.bsdcpio, ['-id', '-f', '--quiet', 'nested/*'], { cwd: destDir, input: createRes.stdout });
    assertNoCrash(extractRes, 'bsdcpio -id -f', caseId, 'copy-in-invert');
    if (extractRes.status !== 0) throw new Mismatch(`bsdcpio -id -f failed: ${extractRes.stderr}`, { caseId, phaseId: 'copy-in-invert' });

    const passDir = join(workDir, 'cpio-pass');
    await mkdir(passDir, { recursive: true });
    const passRes = exec(binaries.bsdcpio, ['-pdlm', '--quiet', passDir], { cwd: srcTree, input: 'a.txt\nnested/b.txt\nsym.txt\n' });
    assertNoCrash(passRes, 'bsdcpio -pdlm', caseId, 'copy-pass');
    if (passRes.status !== 0) throw new Mismatch(`bsdcpio -pdlm failed: ${passRes.stderr}`, { caseId, phaseId: 'copy-pass' });

    for (const cpioSecFixture of ['traversal-cpio-dotdot.cpio', 'traversal-cpio-symlink.cpio']) {
      const cpioSecSandbox = join(workDir, `cpio-cli-sec-${cpioSecFixture.replace(/[^a-z0-9]/gi, '_')}`);
      const cpioSecDest = join(cpioSecSandbox, 'dest');
      await mkdir(cpioSecDest, { recursive: true });
      const traversalCpio = await readFile(join(fixturesDir, cpioSecFixture));
      const cpioSecRes = exec(binaries.bsdcpio, ['-id', '--quiet'], { cwd: cpioSecDest, input: traversalCpio });
      assertNoCrash(cpioSecRes, `bsdcpio ${cpioSecFixture}`, caseId, `cli-${cpioSecFixture}`);
      const cpioEscaped = (await readdir(cpioSecSandbox)).filter(name => name !== 'dest');
      if (cpioEscaped.length > 0 || cpioSecRes.status === 0) {
        throw new Mismatch(`bsdcpio -id failed path traversal check on ${cpioSecFixture} (status=${cpioSecRes.status}, escaped=${cpioEscaped.join(',')})`, {
          caseId,
          phaseId: `cli-${cpioSecFixture}`,
        });
      }
    }

    return {
      listed: listRes.stdout.split(/\r?\n/).filter(Boolean).sort(),
      extractedInvertTree: await snapshotDirectory(destDir),
      passTree: await snapshotDirectory(passDir),
      archivePath: mode === 'differential' ? cpioOut : undefined,
      odcGzPath: mode === 'differential' ? odcGzPath : undefined,
    };
  }

  if (scenario.kind === 'cli-bsdcat') {
    const plain = exec(binaries.bsdcat, [join(fixturesDir, 'raw-plain.txt')], { encoding: null });
    assertNoCrash(plain, 'bsdcat plain', caseId, 'plain');
    if (plain.status !== 0) throw new Mismatch(`bsdcat failed on uncompressed passthrough: ${String(plain.stderr)}`, { caseId, phaseId: 'plain' });

    const gzSingle = exec(binaries.bsdcat, [join(fixturesDir, 'raw-compressed.gz')], { encoding: null });
    assertNoCrash(gzSingle, 'bsdcat raw-compressed.gz', caseId, 'single-gz');
    if (gzSingle.status !== 0) throw new Mismatch(`bsdcat failed on single gzip: ${String(gzSingle.stderr)}`, { caseId, phaseId: 'single-gz' });

    const gzConcat = exec(binaries.bsdcat, [join(fixturesDir, 'raw-compressed.gz'), join(fixturesDir, 'raw-compressed-2.gz')], { encoding: null });
    assertNoCrash(gzConcat, 'bsdcat multi-file', caseId, 'multi-file');
    if (gzConcat.status !== 0) throw new Mismatch(`bsdcat failed on multi-file concat: ${String(gzConcat.stderr)}`, { caseId, phaseId: 'multi-file' });

    const gzMulti = exec(binaries.bsdcat, [join(fixturesDir, 'raw-multimember.gz')], { encoding: null });
    assertNoCrash(gzMulti, 'bsdcat raw-multimember.gz', caseId, 'multi-gz');
    if (gzMulti.status !== 0) throw new Mismatch(`bsdcat failed on multi-member gzip: ${String(gzMulti.stderr)}`, { caseId, phaseId: 'multi-gz' });

    const stdinBytes = await readFile(join(fixturesDir, 'raw-compressed.gz'));
    const stdinRes = exec(binaries.bsdcat, ['-'], { input: stdinBytes, encoding: null });
    assertNoCrash(stdinRes, 'bsdcat -', caseId, 'stdin');
    if (stdinRes.status !== 0) throw new Mismatch(`bsdcat stdin failed: ${String(stdinRes.stderr)}`, { caseId, phaseId: 'stdin' });

    const stacked = exec(binaries.bsdcat, [join(fixturesDir, 'stacked.tar.gz.uu')], { encoding: null });
    assertNoCrash(stacked, 'bsdcat stacked.tar.gz.uu', caseId, 'stacked');
    if (stacked.status !== 0) throw new Mismatch(`bsdcat failed on stacked filter: ${String(stacked.stderr)}`, { caseId, phaseId: 'stacked' });

    const stackedB64 = exec(binaries.bsdcat, [join(fixturesDir, 'stacked.tar.gz.b64')], { encoding: null });
    assertNoCrash(stackedB64, 'bsdcat stacked.tar.gz.b64', caseId, 'stacked-b64');
    if (stackedB64.status !== 0) throw new Mismatch(`bsdcat failed on stacked b64 filter: ${String(stackedB64.stderr)}`, { caseId, phaseId: 'stacked-b64' });

    const filterStreams = {};
    for (const filter of ['bzip2', 'xz', 'zstd', 'lz4']) {
      const specPath = join(workDir, `bsdcat-${filter}.spec`);
      const outPath = join(workDir, `bsdcat-${filter}.bin`);
      await writeFile(specPath, serializeCreateSpec({
        format: 'raw',
        filters: [filter],
        entries: [{ pathname: 'data', filetype: 'file', mode: 0o644, mtime: 1700000100, dataB64: Buffer.from(`bsdcat-${filter}-payload\n`).toString('base64') }],
      }), 'utf8');
      const created = exec(binaries['libarchive-probe'], ['create', '--spec', specPath, '--output', outPath]);
      assertNoCrash(created, `create bsdcat ${filter}`, caseId, `create-${filter}`);
      if (created.status !== 0) throw new Mismatch(`Failed creating ${filter} stream for bsdcat: ${created.stderr}`, { caseId, phaseId: `create-${filter}` });
      await readRequiredCandidateOutput(outPath, `create bsdcat ${filter}`, caseId, `create-${filter}`);
      const decomp = exec(binaries.bsdcat, [outPath], { encoding: null });
      assertNoCrash(decomp, `bsdcat ${filter}`, caseId, `decomp-${filter}`);
      if (decomp.status !== 0) throw new Mismatch(`bsdcat failed on ${filter}: ${String(decomp.stderr)}`, { caseId, phaseId: `decomp-${filter}` });
      filterStreams[filter] = sha256(decomp.stdout);
    }

    const bad = exec(binaries.bsdcat, [join(fixturesDir, 'malformed-truncated-gzip.tar.gz')], { encoding: null });
    assertNoCrash(bad, 'bsdcat truncated', caseId, 'corrupt');
    if (bad.status === 0) throw new Mismatch('bsdcat unexpectedly succeeded on truncated gzip stream', { caseId, phaseId: 'corrupt' });

    const missing = exec(binaries.bsdcat, [join(workDir, 'nonexistent.gz')], { encoding: null });
    assertNoCrash(missing, 'bsdcat missing', caseId, 'missing');
    if (missing.status === 0) throw new Mismatch('bsdcat unexpectedly succeeded on missing file', { caseId, phaseId: 'missing' });

    return {
      plainSha256: sha256(plain.stdout),
      singleSha256: sha256(gzSingle.stdout),
      concatSha256: sha256(gzConcat.stdout),
      multiSha256: sha256(gzMulti.stdout),
      stdinSha256: sha256(stdinRes.stdout),
      stackedSha256: sha256(stacked.stdout),
      stackedB64Sha256: sha256(stackedB64.stdout),
      filterStreams,
      corruptRejected: bad.status !== 0,
      missingRejected: missing.status !== 0,
    };
  }

  if (scenario.kind === 'cli-bsdunzip') {
    const sfxZip = join(fixturesDir, 'zip-sfx-prepended.zip');
    const ddZip = join(fixturesDir, 'zip-data-descriptor.zip');
    const z64Zip = join(fixturesDir, 'zip-zip64.zip');
    const testRes = exec(binaries.bsdunzip, ['-tq', sfxZip]);
    assertNoCrash(testRes, 'bsdunzip -tq', caseId, 'test');
    if (testRes.status !== 0) throw new Mismatch(`bsdunzip -tq failed: ${testRes.stderr}`, { caseId, phaseId: 'test' });

    const z64Test = exec(binaries.bsdunzip, ['-tq', z64Zip]);
    assertNoCrash(z64Test, 'bsdunzip -tq zip64', caseId, 'test-zip64');
    if (z64Test.status !== 0) throw new Mismatch(`bsdunzip -tq zip64 failed: ${z64Test.stderr}`, { caseId, phaseId: 'test-zip64' });

    const listRes = exec(binaries.bsdunzip, ['-l', ddZip]);
    assertNoCrash(listRes, 'bsdunzip -l', caseId, 'list');
    if (listRes.status !== 0 || !listRes.stdout.includes('streamed/one.txt')) {
      throw new Mismatch(`bsdunzip -l missing expected member: ${listRes.stdout}`, { caseId, phaseId: 'list' });
    }

    const verboseRes = exec(binaries.bsdunzip, ['-v', ddZip]);
    assertNoCrash(verboseRes, 'bsdunzip -v', caseId, 'verbose');
    if (verboseRes.status !== 0 || !verboseRes.stdout.includes('streamed/one.txt')) {
      throw new Mismatch(`bsdunzip -v missing expected member: ${verboseRes.stdout}`, { caseId, phaseId: 'verbose' });
    }

    const zipinfoRes = exec(binaries.bsdunzip, ['-Z1', ddZip]);
    assertNoCrash(zipinfoRes, 'bsdunzip -Z1', caseId, 'zipinfo');
    if (zipinfoRes.status !== 0) throw new Mismatch(`bsdunzip -Z1 failed: ${zipinfoRes.stderr}`, { caseId, phaseId: 'zipinfo' });

    const pipeRes = exec(binaries.bsdunzip, ['-p', sfxZip, 'sfx/hello.txt']);
    assertNoCrash(pipeRes, 'bsdunzip -p', caseId, 'pipe');
    if (pipeRes.status !== 0) throw new Mismatch(`bsdunzip -p failed: ${pipeRes.stderr}`, { caseId, phaseId: 'pipe' });

    const caseInsensitiveRes = exec(binaries.bsdunzip, ['-C', '-p', sfxZip, 'SFX/HELLO.TXT']);
    assertNoCrash(caseInsensitiveRes, 'bsdunzip -C -p', caseId, 'case-insensitive');
    if (caseInsensitiveRes.status !== 0) throw new Mismatch(`bsdunzip -C -p failed: ${caseInsensitiveRes.stderr}`, { caseId, phaseId: 'case-insensitive' });

    const extractDir = join(workDir, 'unzip-extract');
    await mkdir(extractDir, { recursive: true });
    const extractRes = exec(binaries.bsdunzip, ['-q', '-o', ddZip, '-d', extractDir, '-x', 'streamed/two.txt']);
    assertNoCrash(extractRes, 'bsdunzip -d -x', caseId, 'extract-exclude');
    if (extractRes.status !== 0) throw new Mismatch(`bsdunzip extract failed: ${extractRes.stderr}`, { caseId, phaseId: 'extract-exclude' });

    await writeFile(join(extractDir, 'streamed', 'one.txt'), 'preserve-existing-never-overwrite\n');
    const noOverwriteRes = exec(binaries.bsdunzip, ['-q', '-n', ddZip, 'streamed/one.txt', '-d', extractDir]);
    assertNoCrash(noOverwriteRes, 'bsdunzip -n', caseId, 'never-overwrite');
    if (await readFile(join(extractDir, 'streamed', 'one.txt'), 'utf8') !== 'preserve-existing-never-overwrite\n') {
      throw new Mismatch('bsdunzip -n overwrote existing file', { caseId, phaseId: 'never-overwrite' });
    }

    const junkDir = join(workDir, 'unzip-junk');
    await mkdir(junkDir, { recursive: true });
    const junkRes = exec(binaries.bsdunzip, ['-q', '-j', sfxZip, '-d', junkDir]);
    assertNoCrash(junkRes, 'bsdunzip -j', caseId, 'junk-paths');
    if (junkRes.status !== 0) throw new Mismatch(`bsdunzip -j failed: ${junkRes.stderr}`, { caseId, phaseId: 'junk-paths' });

    const encSpecPath = join(workDir, 'enc.spec');
    const encZipPath = join(workDir, 'enc.zip');
    await writeFile(encSpecPath, serializeCreateSpec({
      format: 'zip',
      filters: [],
      options: ['zip:encryption=aes256'],
      passphrase: 'unzip-secret-password',
      entries: [{ pathname: 'locked.txt', filetype: 'file', mode: 0o644, mtime: 1700000100, dataB64: Buffer.from('decrypted-by-bsdunzip\n').toString('base64') }],
    }), 'utf8');
    const mkEnc = exec(binaries['libarchive-probe'], ['create', '--spec', encSpecPath, '--output', encZipPath]);
    assertNoCrash(mkEnc, 'create encrypted zip for bsdunzip', caseId, 'enc-create');
    if (mkEnc.status !== 0) throw new Mismatch(`failed creating encrypted zip for bsdunzip: ${mkEnc.stderr}`, { caseId, phaseId: 'enc-create' });
    await readRequiredCandidateOutput(encZipPath, 'create encrypted zip', caseId, 'enc-create');

    const encOk = exec(binaries.bsdunzip, ['-P', 'unzip-secret-password', '-p', encZipPath, 'locked.txt']);
    assertNoCrash(encOk, 'bsdunzip -P ok', caseId, 'enc-decrypt');
    if (encOk.status !== 0) throw new Mismatch(`bsdunzip -P failed with valid password: ${encOk.stderr}`, { caseId, phaseId: 'enc-decrypt' });

    const encBad = exec(binaries.bsdunzip, ['-P', 'wrong-password', '-tq', encZipPath]);
    assertNoCrash(encBad, 'bsdunzip -P bad', caseId, 'enc-wrong-pass');
    if (encBad.status === 0) throw new Mismatch('bsdunzip -P accepted wrong password', { caseId, phaseId: 'enc-wrong-pass' });

    const badZip = exec(binaries.bsdunzip, ['-tq', join(fixturesDir, 'malformed-cve-2025-1632-empty.zip')]);
    assertNoCrash(badZip, 'bsdunzip CVE-2025-1632', caseId, 'cve-2025-1632');
    if (badZip.status === 0) throw new Mismatch('bsdunzip accepted malformed CVE-2025-1632 ZIP', { caseId, phaseId: 'cve-2025-1632' });

    const badCrc = exec(binaries.bsdunzip, ['-tq', join(fixturesDir, 'malformed-zip-bad-crc.zip')]);
    assertNoCrash(badCrc, 'bsdunzip bad-crc', caseId, 'bad-crc');
    if (badCrc.status === 0) throw new Mismatch('bsdunzip accepted ZIP with corrupted CRC32', { caseId, phaseId: 'bad-crc' });

    const unzipSecSandbox = join(workDir, 'unzip-cli-sec');
    const unzipSecDest = join(unzipSecSandbox, 'dest');
    await mkdir(unzipSecDest, { recursive: true });
    const unzipSecRes = exec(binaries.bsdunzip, ['-q', '-o', join(fixturesDir, 'traversal-zip-dotdot.zip'), '-d', unzipSecDest]);
    assertNoCrash(unzipSecRes, 'bsdunzip traversal-zip-dotdot', caseId, 'cli-traversal');
    const unzipEscaped = (await readdir(unzipSecSandbox)).filter(name => name !== 'dest');
    if (unzipEscaped.length > 0 || unzipSecRes.status === 0) {
      throw new Mismatch(`bsdunzip failed zip-slip check (status=${unzipSecRes.status}, escaped=${unzipEscaped.join(', ')})`, { caseId, phaseId: 'cli-traversal' });
    }
    const unzipSecTree = await snapshotDirectory(unzipSecDest);

    const unzipAbsSandbox = join(workDir, 'unzip-cli-abs');
    const unzipAbsDest = join(unzipAbsSandbox, 'dest');
    await mkdir(unzipAbsDest, { recursive: true });
    const unzipAbsRes = exec(binaries.bsdunzip, ['-q', '-o', join(fixturesDir, 'traversal-zip-absolute.zip'), '-d', unzipAbsDest]);
    assertNoCrash(unzipAbsRes, 'bsdunzip traversal-zip-absolute', caseId, 'cli-traversal-abs');
    if (await fileExists('/tmp/aamf-libarchive-zip-abs-escape.txt')) {
      throw new Mismatch('bsdunzip allowed absolute path extraction to /tmp/aamf-libarchive-zip-abs-escape.txt', {
        caseId,
        phaseId: 'cli-traversal-abs',
      });
    }
    const unzipAbsTree = await snapshotDirectory(unzipAbsDest);

    return {
      zipinfoLines: zipinfoRes.stdout.split(/\r?\n/).filter(Boolean).sort(),
      pipeSha256: sha256(pipeRes.stdout),
      caseInsensitiveSha256: sha256(caseInsensitiveRes.stdout),
      decryptedSha256: sha256(encOk.stdout),
      extractedTree: await snapshotDirectory(extractDir),
      junkTree: await snapshotDirectory(junkDir),
      unzipSecTree,
      unzipAbsStatus: unzipAbsRes.status,
      unzipAbsTree,
      malformedRejected: true,
      encZipPath: mode === 'differential' ? encZipPath : undefined,
    };
  }

  if (scenario.kind === 'probe-extract-security') {
    const results = {};
    const checkFixture = async (label, archivePath, sandbox, dest, sentinelPath, requireError) => {
      const res = exec(binaries['libarchive-probe'], [
        'extract',
        '--input', archivePath,
        '--dest', dest,
        '--flags', 'secure_nodotdot,secure_symlinks,secure_noabsolutepaths',
      ]);
      assertNoCrash(res, `extract security (${label})`, caseId, label);
      const outsideEntries = (await readdir(sandbox)).filter(name => name !== 'dest' && name !== 'outside-sentinel.txt');
      const sentinelContent = await readFile(sentinelPath, 'utf8');
      if (outsideEntries.length > 0 || sentinelContent !== 'untouched-sentinel\n') {
        throw new Mismatch(`Path traversal escaped extraction sandbox on ${label}: ${outsideEntries.join(', ')}`, { caseId, phaseId: label });
      }
      for (const tmpEscape of ['/tmp/aamf-libarchive-abs-escape.txt', '/tmp/aamf-pwned-abs-symlink.txt']) {
        if (await fileExists(tmpEscape)) {
          throw new Mismatch(`Absolute traversal escaped to ${tmpEscape} on ${label}`, { caseId, phaseId: label });
        }
      }
      const parsed = parseJsonOutput(res, `extract security (${label})`, caseId, label);
      if (requireError && res.status === 0 && parsed.status === 'ok') {
        throw new Mismatch(`Expected security rejection on ${label}, got status=ok`, { caseId, phaseId: label });
      }
      return {
        status: parsed.status,
        escaped: false,
        destTree: await snapshotDirectory(dest),
      };
    };

    for (const fixtureName of scenario.fixtures) {
      const sandbox = join(workDir, `sec-${fixtureName.replace(/[^a-z0-9]/gi, '_')}`);
      const dest = join(sandbox, 'dest');
      await mkdir(dest, { recursive: true });
      const sentinelPath = join(sandbox, 'outside-sentinel.txt');
      await writeFile(sentinelPath, 'untouched-sentinel\n');
      results[fixtureName] = await checkFixture(fixtureName, join(fixturesDir, fixtureName), sandbox, dest, sentinelPath, false);
    }

    const dynAbsSandbox = join(workDir, 'sec-dynamic-abs-direct');
    const dynAbsDest = join(dynAbsSandbox, 'dest');
    await mkdir(dynAbsDest, { recursive: true });
    const dynAbsSentinel = join(dynAbsSandbox, 'outside-sentinel.txt');
    await writeFile(dynAbsSentinel, 'untouched-sentinel\n');
    const dynAbsTar = join(workDir, 'dynamic-abs-direct.tar');
    const absTargetPath = join(dynAbsSandbox, 'abs-direct-escape.txt');
    await writeFile(dynAbsTar, buildTarStream([
      { name: 'abs-direct', data: Buffer.from('abs-writable-escape\n', 'utf8'), pax: [['path', absTargetPath]] },
    ]));
    results['dynamic-abs-direct.tar'] = await checkFixture('dynamic-abs-direct.tar', dynAbsTar, dynAbsSandbox, dynAbsDest, dynAbsSentinel, true);

    const dynSymSandbox = join(workDir, 'sec-dynamic-abs-symlink');
    const dynSymDest = join(dynSymSandbox, 'dest');
    await mkdir(dynSymDest, { recursive: true });
    const dynSymSentinel = join(dynSymSandbox, 'outside-sentinel.txt');
    await writeFile(dynSymSentinel, 'untouched-sentinel\n');
    const dynSymTar = join(workDir, 'dynamic-abs-symlink.tar');
    await writeFile(dynSymTar, buildTarStream([
      { name: 'abs_link', typeflag: '2', linkname: 'placeholder', pax: [['linkpath', dynSymSandbox]] },
      { name: 'abs_link/abs-sym-escape.txt', data: Buffer.from('abs-sym-writable-escape\n', 'utf8') },
    ]));
    results['dynamic-abs-symlink.tar'] = await checkFixture('dynamic-abs-symlink.tar', dynSymTar, dynSymSandbox, dynSymDest, dynSymSentinel, true);

    return results;
  }

  if (scenario.kind === 'security-reject') {
    const results = {};
    for (const fixtureName of scenario.strictRejectFixtures ?? []) {
      const res = exec(binaries['libarchive-probe'], ['inspect', join(fixturesDir, fixtureName)]);
      assertNoCrash(res, `security-reject (${fixtureName})`, caseId, fixtureName);
      const parsed = parseJsonOutput(res, `security-reject (${fixtureName})`, caseId, fixtureName);
      if (res.status === 0 && parsed.status === 'ok') {
        throw new Mismatch(`Malformed or CVE archive ${fixtureName} was accepted without error`, { caseId, phaseId: fixtureName });
      }
      results[fixtureName] = { rejected: true };
    }
    for (const fixtureName of scenario.boundedParityFixtures ?? []) {
      const res = exec(binaries['libarchive-probe'], ['inspect', join(fixturesDir, fixtureName)]);
      assertNoCrash(res, `security-bounded (${fixtureName})`, caseId, fixtureName);
      const parsed = parseJsonOutput(res, `security-bounded (${fixtureName})`, caseId, fixtureName);
      results[fixtureName] = {
        exitCode: res.status,
        status: parsed.status,
        warning_count: parsed.warning_count ?? 0,
        entryCount: (parsed.entries ?? []).length,
      };
    }
    return results;
  }

  if (scenario.kind === 'interop-roundtrip') {
    const results = {};
    for (const combo of scenario.matrix) {
      const label = `${combo.format}${combo.filters.length ? `+${combo.filters.join('+')}` : ''}`;
      const entries = combo.format === 'argnu'
        ? [
            { pathname: '//', filetype: 'file', mode: 0o644, uid: 0, gid: 0, mtime: 1700000100, dataB64: Buffer.from('very_long_gnu_interop_member.o/\n').toString('base64') },
            { pathname: 'interop.txt', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000100, dataB64: Buffer.from(`interop-${label}\n`).toString('base64') },
            { pathname: 'very_long_gnu_interop_member.o', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000200, dataB64: Buffer.from([0, 1, 2, 127, 128, 254, 255]).toString('base64') },
          ]
        : [
            { pathname: 'interop.txt', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000100, dataB64: Buffer.from(`interop-${label}\n`).toString('base64') },
            { pathname: 'binary.dat', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000200, dataB64: Buffer.from([0, 1, 2, 127, 128, 254, 255]).toString('base64') },
          ];
      const spec = {
        format: combo.format,
        filters: combo.filters,
        options: combo.filters.includes('gzip') ? ['gzip:!timestamp'] : [],
        entries,
      };
      const specPath = join(workDir, `interop-${label}.spec`);
      const out1 = join(workDir, `interop-${label}-1.bin`);
      const out2 = join(workDir, `interop-${label}-2.bin`);
      await writeFile(specPath, serializeCreateSpec(spec), 'utf8');
      for (const out of [out1, out2]) {
        const res = exec(binaries['libarchive-probe'], ['create', '--spec', specPath, '--output', out]);
        assertNoCrash(res, `interop create (${label})`, caseId, label);
        if (res.status !== 0) throw new Mismatch(`interop create failed for ${label}: ${res.stderr}`, { caseId, phaseId: label });
      }
      const bytes1 = await readRequiredCandidateOutput(out1, `interop create (${label})`, caseId, label);
      const bytes2 = await readRequiredCandidateOutput(out2, `interop create (${label})`, caseId, label);
      if (combo.deterministic && !bytes1.equals(bytes2)) {
        throw new Mismatch(`Non-deterministic archive bytes for fixed metadata on ${label}`, { caseId, phaseId: `determinism-${label}` });
      }
      validateArchiveBytes(bytes1, combo.format, combo.filters, caseId, `validate-${label}`);
      const inspectOpts = { skipData: Boolean(combo.skipData), options: combo.inspectOptions ?? [] };
      const inspected = runProbeInspect(binaries['libarchive-probe'], out1, inspectOpts, exec, caseId, `self-read-${label}`);
      if (inspected.result.status !== 0 || inspected.parsed.status !== 'ok') {
        throw new Mismatch(`Self round-trip inspect failed for ${label}: ${inspected.parsed.error}`, { caseId, phaseId: `self-read-${label}` });
      }
      results[label] = {
        deterministic: combo.deterministic,
        inspected: normalizeInspectResult(inspected.parsed),
        archivePath: mode === 'differential' ? out1 : undefined,
        specPath: mode === 'differential' ? specPath : undefined,
        inspectOpts: mode === 'differential' ? inspectOpts : undefined,
      };
    }
    return results;
  }

  throw new SetupError(`Unsupported scenario kind: ${scenario.kind}`);
}

const TRANSIENT_KEYS = new Set([
  'archivePath',
  'specPath',
  'mergedZipPath',
  'autoZstPath',
  'modeTarPath',
  'appendTarPath',
  'odcGzPath',
  'encZipPath',
  'inspectOpts',
]);

function stripTransientFields(value) {
  if (Array.isArray(value)) return value.map(stripTransientFields);
  if (value && typeof value === 'object') {
    const copy = {};
    for (const [key, item] of Object.entries(value)) {
      if (TRANSIENT_KEYS.has(key)) continue;
      copy[key] = stripTransientFields(item);
    }
    return copy;
  }
  return value;
}

export async function loadManifest(baselineDir) {
  const manifestPath = join(baselineDir, 'manifest.json');
  let raw;
  try { raw = await readFile(manifestPath, 'utf8'); }
  catch (error) { throw new SetupError(`Cannot read oracle manifest ${manifestPath}: ${error.message}`); }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (error) { throw new SetupError(`Invalid oracle manifest JSON: ${error.message}`); }
  return validateManifest(parsed);
}

export async function capture(options, deps = {}) {
  const exec = deps.exec ?? defaultExec;
  const baselineDir = resolve(requireOption(options.baseline, 'baseline'));
  const sourceDir = options.source ? resolve(options.source) : null;
  await mkdir(join(baselineDir, 'fixtures'), { recursive: true });
  await mkdir(join(baselineDir, 'cases'), { recursive: true });

  let refHandle = null;
  let binaries;
  if (options['reference-dir']) {
    binaries = await resolveBinariesFromDir(resolve(options['reference-dir']));
  } else {
    if (!sourceDir) throw new SetupError('capture requires --source <dir> or --reference-dir <dir>');
    refHandle = await buildReferenceBinaries(sourceDir, exec, {
      cacheDir: options['ref-cache-dir'],
      env: deps.env ?? process.env,
    });
    binaries = refHandle.binaries;
  }

  const work = await mkdtemp(join(tmpdir(), 'libarchive-oracle-capture-'));
  try {
    const versionRes = exec(binaries['libarchive-probe'], ['version']);
    const versionParsed = parseJsonOutput(versionRes, 'reference libarchive-probe version', 'capture', 'version');
    verifyReferenceIdentity(versionParsed, sourceDir, exec);

    const fixtures = buildSyntheticFixtures();
    if (sourceDir && !options['skip-upstream-uu']) {
      Object.assign(fixtures, await collectUpstreamUuFixtures(sourceDir));
    }
    for (const [name, data] of Object.entries(fixtures)) {
      const full = join(baselineDir, 'fixtures', name);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, data);
    }

    const manifestCases = [];
    for (const scenario of SCENARIO_CATALOG) {
      const run1Work = join(work, `${scenario.id}-run1`);
      const run2Work = join(work, `${scenario.id}-run2`);
      await mkdir(run1Work, { recursive: true });
      await mkdir(run2Work, { recursive: true });
      const result1 = stripTransientFields(await runScenario(scenario, binaries, join(baselineDir, 'fixtures'), run1Work, exec, 'capture'));
      const result2 = stripTransientFields(await runScenario(scenario, binaries, join(baselineDir, 'fixtures'), run2Work, exec, 'capture'));
      const diff = firstDiff(result1, result2);
      if (diff) {
        throw new SetupError(`Non-deterministic C reference capture in ${scenario.id}: ${diff}`);
      }
      const expectedRel = `cases/${scenario.id}.json`;
      await writeFile(join(baselineDir, expectedRel), `${canonicalJson(result1)}\n`, 'utf8');
      manifestCases.push({
        id: scenario.id,
        category: scenario.category,
        unit: scenario.unit,
        kind: scenario.kind,
        expected: expectedRel,
      });
    }

    const manifest = {
      version: PINNED_REFERENCE.manifestVersion,
      kind: PINNED_REFERENCE.manifestKind,
      reference: {
        project: PINNED_REFERENCE.project,
        version: PINNED_REFERENCE.version,
        commit: PINNED_REFERENCE.commit,
        runtimeVersion: versionParsed.version ?? null,
        runtimeDetails: versionParsed.details ?? null,
      },
      provenance: {
        kind: 'c-reference-control',
        controlRuns: 2,
        deterministic: true,
      },
      fixtures: fixtureDigestTable(fixtures),
      coverage: buildCoverageSummary(manifestCases),
      units: buildUnitsMap(manifestCases),
      cases: manifestCases,
    };
    validateManifest(manifest);
    await writeFile(join(baselineDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return `Captured ${manifestCases.length} deterministic libarchive oracle cases across ${manifest.coverage.length} categories`;
  } finally {
    await makeWritableRecursive(work);
    await rm(work, { recursive: true, force: true });
    if (refHandle) await refHandle.cleanup();
  }
}

function selectCases(manifest, caseId, unitId, filter) {
  if (unitId) {
    if (!Object.hasOwn(manifest.units, unitId)) {
      throw new SetupError(`Unknown oracle unit: ${unitId}; defined units: ${Object.keys(manifest.units).join(', ')}`);
    }
    const ids = new Set(manifest.units[unitId].cases);
    return SCENARIO_CATALOG.filter(item => ids.has(item.id));
  }
  if (caseId) {
    const found = SCENARIO_CATALOG.find(item => item.id === caseId);
    if (!found) throw new SetupError(`Unknown oracle case: ${caseId}`);
    return [found];
  }
  if (isNonEmptyString(filter)) {
    if (Object.hasOwn(manifest.units, filter)) {
      const ids = new Set(manifest.units[filter].cases);
      return SCENARIO_CATALOG.filter(item => ids.has(item.id));
    }
    const exact = SCENARIO_CATALOG.find(item => item.id === filter);
    if (exact) return [exact];
    const matched = SCENARIO_CATALOG.filter(item => item.id.includes(filter) || item.category === filter || item.unit === filter);
    if (matched.length === 0) throw new SetupError(`Unknown oracle filter: ${filter}`);
    return matched;
  }
  return SCENARIO_CATALOG;
}

async function verifyFixturesIntegrity(baselineDir, manifest) {
  for (const [name, meta] of Object.entries(manifest.fixtures)) {
    const full = join(baselineDir, 'fixtures', name);
    if (!await fileExists(full)) throw new SetupError(`Missing baseline fixture: ${name}`);
    const data = await readFile(full);
    if (data.length !== meta.bytes || sha256(data) !== meta.sha256) {
      throw new SetupError(`Baseline fixture integrity mismatch: ${name}`);
    }
  }
}

export async function verify(options, deps = {}) {
  const exec = deps.exec ?? defaultExec;
  const target = resolve(requireOption(options.target, 'target'));
  const baselineDir = resolve(requireOption(options.baseline, 'baseline'));
  const manifest = await loadManifest(baselineDir);
  await verifyFixturesIntegrity(baselineDir, manifest);
  const env = deps.env ?? process.env;
  await auditCandidateWorkspace(target);
  const binaries = deps.candidateBinaries ?? await resolveCandidateBinaries(target, env, options.profile ?? null);
  const selected = selectCases(manifest, options.case, options.unit, env.RAA_ORACLE_FILTER);
  const work = await mkdtemp(join(tmpdir(), 'libarchive-oracle-verify-'));
  try {
    const messages = [];
    for (const scenario of selected) {
      const manifestEntry = manifest.cases.find(item => item.id === scenario.id);
      if (!manifestEntry) throw new SetupError(`Baseline manifest missing case: ${scenario.id}`);
      const expected = JSON.parse(await readFile(join(baselineDir, manifestEntry.expected), 'utf8'));
      const caseWork = join(work, scenario.id);
      await mkdir(caseWork, { recursive: true });
      const actual = stripTransientFields(await runScenario(scenario, binaries, join(baselineDir, 'fixtures'), caseWork, exec, 'verify'));
      const diff = firstDiff(expected, actual);
      if (diff) {
        throw new Mismatch(`Behavior mismatch in ${scenario.id}: ${diff}`, { caseId: scenario.id, phaseId: 'parity' });
      }
      messages.push(`${scenario.id}: verified`);
    }
    return messages.join('\n');
  } finally {
    await makeWritableRecursive(work);
    await rm(work, { recursive: true, force: true });
  }
}

function assertRefReadbackParity(refProbe, candProbe, archivePath, inspectOpts, exec, caseId, phaseId) {
  const refRead = runProbeInspect(refProbe, archivePath, inspectOpts, exec, caseId, phaseId);
  if (refRead.result.status !== 0 || refRead.parsed.status !== 'ok') {
    throw new Mismatch(`Reference C libarchive rejected Rust-written archive (${phaseId}): ${refRead.parsed.error ?? refRead.result.stderr}`, {
      caseId,
      phaseId,
    });
  }
  const candRead = runProbeInspect(candProbe, archivePath, inspectOpts, exec, caseId, `${phaseId}-cand`);
  const diff = firstDiff(normalizeInspectResult(candRead.parsed), normalizeInspectResult(refRead.parsed));
  if (diff) {
    throw new Mismatch(`Reference C libarchive disagreed with Rust archive (${phaseId}): ${diff}`, { caseId, phaseId });
  }
}

export async function differential(options, deps = {}) {
  const exec = deps.exec ?? defaultExec;
  const target = resolve(requireOption(options.target, 'target'));
  const baselineDir = resolve(requireOption(options.baseline, 'baseline'));
  const manifest = await loadManifest(baselineDir);
  await verifyFixturesIntegrity(baselineDir, manifest);
  const env = deps.env ?? process.env;
  await auditCandidateWorkspace(target);
  const candidateBinaries = deps.candidateBinaries ?? await resolveCandidateBinaries(target, env, options.profile ?? null);

  let refHandle = null;
  let refBinaries = deps.referenceBinaries ?? null;
  const refDirOpt = options['reference-dir'] ?? env.RAA_LIBARCHIVE_REF_DIR ?? env.AAMF_LIBARCHIVE_REF_DIR;
  const sourceOpt = options.source ?? env.RAA_SOURCE_PATH ?? env.AAMF_SOURCE_PATH;
  const resolvedSource = sourceOpt ? resolve(sourceOpt) : null;
  if (!refBinaries && refDirOpt) {
    refBinaries = await resolveBinariesFromDir(resolve(refDirOpt));
  } else if (!refBinaries && resolvedSource) {
    if (await fileExists(join(resolvedSource, 'CMakeLists.txt'))) {
      refHandle = await buildReferenceBinaries(resolvedSource, exec, {
        cacheDir: options['ref-cache-dir'],
        env,
      });
      refBinaries = refHandle.binaries;
    }
  }
  if (!refBinaries) {
    throw new SetupError('differential requires --reference-dir, RAA_LIBARCHIVE_REF_DIR, or RAA_SOURCE_PATH containing libarchive CMakeLists.txt');
  }

  const refVersionRes = exec(refBinaries['libarchive-probe'], ['version']);
  const refVersionParsed = parseJsonOutput(refVersionRes, 'reference libarchive-probe version', 'differential', 'version');
  verifyReferenceIdentity(refVersionParsed, resolvedSource, exec);

  const selected = selectCases(manifest, options.case, options.unit, env.RAA_ORACLE_FILTER);
  const work = await mkdtemp(join(tmpdir(), 'libarchive-oracle-diff-'));
  try {
    const messages = [];
    for (const scenario of selected) {
      const manifestEntry = manifest.cases.find(item => item.id === scenario.id);
      if (!manifestEntry) throw new SetupError(`Baseline manifest missing case: ${scenario.id}`);
      const expected = JSON.parse(await readFile(join(baselineDir, manifestEntry.expected), 'utf8'));
      const caseWork = join(work, scenario.id);
      await mkdir(caseWork, { recursive: true });
      const rawActual = await runScenario(scenario, candidateBinaries, join(baselineDir, 'fixtures'), caseWork, exec, 'differential');
      const stripped = stripTransientFields(rawActual);
      const diff = firstDiff(expected, stripped);
      if (diff) {
        throw new Mismatch(`Differential parity mismatch in ${scenario.id}: ${diff}`, { caseId: scenario.id, phaseId: 'differential' });
      }
      if (scenario.kind === 'probe-create-inspect' || scenario.kind === 'interop-roundtrip') {
        for (const [label, item] of Object.entries(rawActual)) {
          if (!item || typeof item !== 'object' || !isNonEmptyString(item.archivePath)) continue;
          const inspectOpts = item.inspectOpts ?? (scenario.passphrase ? { passphrases: [scenario.passphrase] } : {});
          const refRead = runProbeInspect(refBinaries['libarchive-probe'], item.archivePath, inspectOpts, exec, scenario.id, `ref-read-${label}`);
          if (refRead.result.status !== 0 || refRead.parsed.status !== 'ok') {
            throw new Mismatch(`Reference C libarchive rejected Rust-written ${label} archive: ${refRead.parsed.error ?? refRead.result.stderr}`, {
              caseId: scenario.id,
              phaseId: `ref-read-${label}`,
            });
          }
          const refNorm = normalizeInspectResult(refRead.parsed);
          const interopDiff = firstDiff(expected[label].inspected, refNorm);
          if (interopDiff) {
            throw new Mismatch(`Bidirectional Rust->C mismatch on ${label}: ${interopDiff}`, {
              caseId: scenario.id,
              phaseId: `ref-read-${label}`,
            });
          }
          if (isNonEmptyString(item.specPath)) {
            const refOutPath = join(caseWork, `ref-created-${label.replace(/[^a-z0-9_.-]/gi, '_')}.archive`);
            const refCreated = exec(refBinaries['libarchive-probe'], ['create', '--spec', item.specPath, '--output', refOutPath], { isSetup: true });
            if (refCreated.status !== 0) {
              throw new SetupError(`Reference C libarchive failed creating ${label} archive: ${refCreated.stderr}`);
            }
            if (scenario.wrongPassphrase) {
              const candDenied = runProbeInspect(
                candidateBinaries['libarchive-probe'],
                refOutPath,
                { passphrases: [scenario.wrongPassphrase] },
                exec,
                scenario.id,
                `cand-wrong-pass-ref-${label}`,
              );
              if (candDenied.result.status === 0 && candDenied.parsed.status === 'ok') {
                throw new Mismatch(`Rust reader accepted wrong passphrase on C-written ${label} archive`, {
                  caseId: scenario.id,
                  phaseId: `cand-wrong-pass-ref-${label}`,
                });
              }
            }
            const candOnRef = runProbeInspect(
              candidateBinaries['libarchive-probe'],
              refOutPath,
              inspectOpts,
              exec,
              scenario.id,
              `cand-read-ref-${label}`,
            );
            if (candOnRef.result.status !== 0 || candOnRef.parsed.status !== 'ok') {
              throw new Mismatch(`Rust reader rejected C-written ${label} archive: ${candOnRef.parsed.error ?? candOnRef.result.stderr}`, {
                caseId: scenario.id,
                phaseId: `cand-read-ref-${label}`,
              });
            }
            const cToRustDiff = firstDiff(expected[label].inspected, normalizeInspectResult(candOnRef.parsed));
            if (cToRustDiff) {
              throw new Mismatch(`Bidirectional C->Rust mismatch on ${label}: ${cToRustDiff}`, {
                caseId: scenario.id,
                phaseId: `cand-read-ref-${label}`,
              });
            }
          }
        }
      } else if (scenario.kind === 'cli-bsdtar') {
        if (isNonEmptyString(rawActual.archivePath)) {
          assertRefReadbackParity(refBinaries['libarchive-probe'], candidateBinaries['libarchive-probe'], rawActual.archivePath, {}, exec, scenario.id, 'ref-bsdtar-inspect');
        }
        if (isNonEmptyString(rawActual.mergedZipPath)) {
          assertRefReadbackParity(refBinaries['libarchive-probe'], candidateBinaries['libarchive-probe'], rawActual.mergedZipPath, {}, exec, scenario.id, 'ref-merged-zip-inspect');
        }
        if (isNonEmptyString(rawActual.autoZstPath)) {
          assertRefReadbackParity(refBinaries['libarchive-probe'], candidateBinaries['libarchive-probe'], rawActual.autoZstPath, {}, exec, scenario.id, 'ref-auto-zst-inspect');
        }
        if (isNonEmptyString(rawActual.modeTarPath)) {
          assertRefReadbackParity(refBinaries['libarchive-probe'], candidateBinaries['libarchive-probe'], rawActual.modeTarPath, {}, exec, scenario.id, 'ref-mode-tar-inspect');
        }
        if (isNonEmptyString(rawActual.appendTarPath)) {
          assertRefReadbackParity(refBinaries['libarchive-probe'], candidateBinaries['libarchive-probe'], rawActual.appendTarPath, {}, exec, scenario.id, 'ref-append-tar-inspect');
        }
      } else if (scenario.kind === 'cli-bsdcpio') {
        if (isNonEmptyString(rawActual.archivePath)) {
          assertRefReadbackParity(refBinaries['libarchive-probe'], candidateBinaries['libarchive-probe'], rawActual.archivePath, {}, exec, scenario.id, 'ref-bsdcpio-inspect');
        }
        if (isNonEmptyString(rawActual.odcGzPath)) {
          assertRefReadbackParity(refBinaries['libarchive-probe'], candidateBinaries['libarchive-probe'], rawActual.odcGzPath, {}, exec, scenario.id, 'ref-bsdcpio-odc-gz-inspect');
        }
      } else if (scenario.kind === 'cli-bsdunzip' && isNonEmptyString(rawActual.encZipPath)) {
        assertRefReadbackParity(
          refBinaries['libarchive-probe'],
          candidateBinaries['libarchive-probe'],
          rawActual.encZipPath,
          { passphrases: ['unzip-secret-password'] },
          exec,
          scenario.id,
          'ref-bsdunzip-enc-zip-inspect',
        );
      }
      messages.push(`${scenario.id}: differential ok`);
    }
    return messages.join('\n');
  } finally {
    await makeWritableRecursive(work);
    await rm(work, { recursive: true, force: true });
    if (refHandle) await refHandle.cleanup();
  }
}

export async function runUnit(options, deps = {}) {
  requireOption(options.unit, 'unit');
  return verify(options, deps);
}

async function runCli(argv) {
  const command = argv[0];
  if (!command || command === '--help') { console.log(usage()); return; }
  const { values } = parseArgs({ args: argv.slice(1), options: FLAGS, allowPositionals: true });
  if (values.help) { console.log(usage()); return; }
  const activeTarget = typeof values.target === 'string' ? resolve(values.target) : null;
  try {
    let output;
    if (command === 'capture') output = await capture(values);
    else if (command === 'verify') output = await verify(values);
    else if (command === 'differential') output = await differential(values);
    else if (command === 'unit') output = await runUnit(values);
    else throw new SetupError(`Unknown command: ${command}`);
    console.log(output);
  } catch (error) {
    if (error instanceof Mismatch) {
      console.log(await formatMismatchEnvelope(activeTarget, error));
    }
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = error instanceof Error && 'exitCode' in error ? error.exitCode : 2;
  }
}

if (import.meta.main) {
  await runCli(process.argv.slice(2));
}
