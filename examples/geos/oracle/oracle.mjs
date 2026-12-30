#!/usr/bin/env node
import { constants } from 'node:fs';
import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  GEOS_PINNED_COMMIT, GEOS_PINNED_VERSION, PROTOCOL_VERSION,
  compareResponse, readTarArchive, sha256,
} from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const RUNNER_BIN_NAME = process.platform === 'win32' ? 'geos-oracle-runner.exe' : 'geos-oracle-runner';
const MAX_STDOUT_BYTES = 128 * 1024 * 1024;
const MAX_STDERR_BYTES = 4 * 1024 * 1024;
const MAX_LOG_FIELD_CHARS = 4096;

class Mismatch extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.exitCode = 1;
    this.detail = detail;
  }
}

class SetupError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 2;
  }
}

const flags = {
  bundle: { type: 'string' },
  baseline: { type: 'string' },
  target: { type: 'string' },
  unit: { type: 'string' },
  slice: { type: 'string' },
  profile: { type: 'string', default: 'debug' },
  timeout: { type: 'string', default: '300000' },
  concurrency: { type: 'string' },
  case: { type: 'string' },
  filter: { type: 'string' },
  binary: { type: 'string' },
  assets: { type: 'string' },
  'max-failures': { type: 'string', default: '5' },
  help: { type: 'boolean' },
};

function usage() {
  return [
    'oracle.mjs <verify|capture|differential|unit|slice|list> [options]',
    '  verify --target <dir> [--bundle <tar>] [--baseline <dir>] [--profile <debug|release>] [--case <id>] [--filter <str>] [--concurrency <n>] [--binary <path>]',
    '  capture --bundle <tar> --baseline <dir>',
    '  differential --target <dir> --baseline <dir> [--profile <debug|release>] [--case <id>] [--filter <str>] [--concurrency <n>] [--binary <path>]',
    '  unit --unit <id> --target <dir> --baseline <dir> [--profile <debug|release>] [--binary <path>]',
    '  slice --slice <id> --target <dir> --baseline <dir> [--profile <debug|release>] [--binary <path>]',
    '  list [--bundle <tar>] [--baseline <dir>] [--filter <str>]',
  ].join('\n');
}

function optionString(input, name) {
  if (!input) throw new SetupError(`Missing required option: ${name}`);
  return input;
}

function parseProfile(raw) {
  const profile = raw ?? 'debug';
  if (profile !== 'debug' && profile !== 'release') {
    throw new SetupError(`Invalid --profile: ${profile} (expected debug or release)`);
  }
  return profile;
}

function parsePositiveInt(raw, name, fallback) {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new SetupError(`Invalid --${name}: ${raw} (expected positive integer)`);
  }
  return parsed;
}

async function fileExists(path) {
  try { await access(path, constants.F_OK); return true; } catch { return false; }
}

function validateManifest(manifest) {
  const fail = message => { throw new SetupError(message); };
  if (!manifest || manifest.version !== 1 || manifest.kind !== 'geos-cpp-control') {
    fail('Invalid GEOS oracle manifest');
  }
  if (manifest.protocol !== PROTOCOL_VERSION) {
    fail(`Unsupported GEOS oracle protocol: ${manifest.protocol}`);
  }
  if (!manifest.reference || manifest.reference.project !== 'GEOS' ||
      manifest.reference.version !== GEOS_PINNED_VERSION ||
      manifest.reference.commit !== GEOS_PINNED_COMMIT) {
    fail(`Oracle manifest does not pin GEOS ${GEOS_PINNED_VERSION} at ${GEOS_PINNED_COMMIT}`);
  }
  if (manifest.provenance?.kind !== 'cpp-control' || manifest.provenance?.controlRuns !== 2 ||
      manifest.provenance?.deterministic !== true) {
    fail('Oracle manifest does not carry verified two-run C++ control provenance');
  }
  if (!Array.isArray(manifest.cases) || manifest.cases.length === 0) {
    fail('Oracle manifest has no cases');
  }
  const seen = new Set();
  for (const item of manifest.cases) {
    if (!item || typeof item.id !== 'string' || !item.id || seen.has(item.id)) {
      fail('Invalid or duplicate oracle case id');
    }
    if (typeof item.file !== 'string' || typeof item.sha256 !== 'string' ||
        !Number.isInteger(item.checks) || item.checks <= 0) {
      fail(`Invalid oracle case entry: ${item.id}`);
    }
    seen.add(item.id);
  }
  return manifest;
}

async function openBaselineFromDir(baselineDir) {
  let raw;
  try { raw = await readFile(join(baselineDir, 'manifest.json'), 'utf8'); }
  catch (error) { throw new SetupError(`Cannot read oracle manifest.json: ${error.message}`); }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (error) { throw new SetupError(`Invalid oracle manifest.json: ${error.message}`); }
  const manifest = validateManifest(parsed);
  return {
    manifest,
    async readCase(relFile) {
      try { return await readFile(join(baselineDir, relFile)); }
      catch (err) { throw new SetupError(`Cannot read oracle case file ${relFile}: ${err.message}`); }
    },
  };
}

async function openBaselineFromBundle(bundlePath) {
  let tarBuf;
  try { tarBuf = await readFile(bundlePath); }
  catch (error) { throw new SetupError(`Oracle bundle not found: ${bundlePath} (${error.message})`); }
  let entries;
  try { entries = readTarArchive(tarBuf); }
  catch (error) { throw new SetupError(`Invalid oracle bundle tar: ${error.message}`); }
  const manifestBuf = entries.get('manifest.json');
  if (!manifestBuf) throw new SetupError('Oracle bundle missing manifest.json');
  let parsed;
  try { parsed = JSON.parse(manifestBuf.toString('utf8')); }
  catch (error) { throw new SetupError(`Invalid oracle manifest.json in bundle: ${error.message}`); }
  const manifest = validateManifest(parsed);
  return {
    manifest,
    entries,
    digest: sha256(tarBuf),
    async readCase(relFile) {
      const entry = entries.get(relFile);
      if (!entry) throw new SetupError(`Oracle bundle missing case file: ${relFile}`);
      return entry;
    },
  };
}

function resolveDefaultBundle(options) {
  const assets = resolve(options.assets ?? process.env.RAA_ORACLE_ASSETS ?? here);
  return resolve(options.bundle ?? join(assets, 'baseline.tar'));
}

async function openBaseline(options) {
  if (options.baseline) {
    return openBaselineFromDir(resolve(options.baseline));
  }
  return openBaselineFromBundle(resolveDefaultBundle(options));
}

async function candidateBinary(target, override, profile = 'debug') {
  const candidates = [];
  if (override) {
    candidates.push(resolve(override));
  } else {
    for (const variable of ['CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET_DIR']) {
      const dir = process.env[variable];
      if (!dir) continue;
      candidates.push(resolve(dir, profile, RUNNER_BIN_NAME));
      candidates.push(resolve(target, dir, profile, RUNNER_BIN_NAME));
    }
    candidates.push(join(target, 'target', profile, RUNNER_BIN_NAME));
    candidates.push(join(target, profile, RUNNER_BIN_NAME));
  }
  for (const candidate of candidates) {
    try {
      const s = await stat(candidate);
      if (!s.isFile()) continue;
      if (process.platform !== 'win32') {
        await access(candidate, constants.X_OK);
      }
      return candidate;
    } catch { continue; }
  }
  throw new SetupError(`Missing ${RUNNER_BIN_NAME} (${profile}) executable; tried ${candidates.join(', ')}`);
}

function resolveSpawnCommand(binary, args) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(binary)) {
    return { cmd: process.env.ComSpec ?? 'cmd.exe', cmdArgs: ['/d', '/s', '/c', binary, ...args] };
  }
  return { cmd: binary, cmdArgs: args };
}

function verifyBinaryProtocol(binary, timeoutMs) {
  const { cmd, cmdArgs } = resolveSpawnCommand(binary, ['--version']);
  const res = spawnSync(cmd, cmdArgs, { encoding: 'utf8', timeout: Math.min(Math.max(timeoutMs, 5_000), 30_000) });
  if (res.error) {
    if (res.error.code === 'ETIMEDOUT') {
      throw new Mismatch(`Candidate ${RUNNER_BIN_NAME} --version timed out`);
    }
    throw new SetupError(`Cannot execute ${binary}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Mismatch(`Candidate ${RUNNER_BIN_NAME} --version exited with ${res.status}: ${res.stderr.trim()}`);
  }
  const actual = res.stdout.trim();
  if (actual !== PROTOCOL_VERSION) {
    throw new Mismatch(`Candidate protocol mismatch: expected '${PROTOCOL_VERSION}', got '${actual}'`);
  }
}

function truncateForLog(value) {
  if (typeof value === 'string') {
    if (value.length <= MAX_LOG_FIELD_CHARS) return value;
    return `${value.slice(0, MAX_LOG_FIELD_CHARS)}... [truncated ${value.length - MAX_LOG_FIELD_CHARS} chars]`;
  }
  if (Array.isArray(value)) {
    if (value.length <= 20) return value.map(truncateForLog);
    return [...value.slice(0, 20).map(truncateForLog), `... [${value.length - 20} more items]`];
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = truncateForLog(v);
    return out;
  }
  return value;
}

function executeCandidateStream(binary, args, records, timeoutMs, caseId, threads = 1) {
  return new Promise((resolvePromise, rejectPromise) => {
    const { cmd, cmdArgs } = resolveSpawnCommand(binary, args);
    const child = spawn(cmd, cmdArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stderrTruncated = false;
    let pendingLine = '';
    let lastCompletedId = null;
    let settled = false;

    const killChild = () => {
      try { child.kill('SIGKILL'); } catch { return; }
    };

    const failWith = (message, extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killChild();
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      rejectPromise(new Mismatch(message, {
        completed: lines.length,
        total: records.length,
        lastCompletedId,
        nextId: threads <= 1 ? (records[lines.length]?.req.id ?? null) : null,
        stderr: stderrTruncated ? `${stderr}\n... [stderr truncated]` : stderr,
        ...extra,
      }));
    };

    const timer = setTimeout(() => {
      const progress = threads <= 1
        ? ` after ${lines.length}/${records.length} checks (last=${lastCompletedId ?? 'none'}, inFlight=${records[lines.length]?.req.id ?? 'unknown'})`
        : ` after ${lines.length}/${records.length} responses`;
      failWith(`Candidate timed out after ${timeoutMs}ms in case ${caseId}${progress}`);
    }, timeoutMs);

    child.stdout.on('data', chunk => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        failWith(`Candidate exceeded ${MAX_STDOUT_BYTES} bytes of stdout in case ${caseId}`);
        return;
      }
      pendingLine += chunk.toString('utf8');
      let nl = pendingLine.indexOf('\n');
      while (nl !== -1) {
        const line = pendingLine.slice(0, nl).trim();
        pendingLine = pendingLine.slice(nl + 1);
        if (line.length > 0) {
          lines.push(line);
          if (threads <= 1 && lines.length <= records.length) {
            lastCompletedId = records[lines.length - 1].req.id;
          }
        }
        nl = pendingLine.indexOf('\n');
      }
    });

    child.stderr.on('data', chunk => {
      if (settled) return;
      if (stderrBytes < MAX_STDERR_BYTES) {
        const remaining = MAX_STDERR_BYTES - stderrBytes;
        stderrChunks.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining));
        stderrBytes += Math.min(chunk.length, remaining);
        if (chunk.length > remaining) stderrTruncated = true;
      } else {
        stderrTruncated = true;
      }
    });

    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(new SetupError(`Failed to spawn candidate in ${caseId}: ${err.message}`));
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const trailing = pendingLine.trim();
      if (trailing.length > 0) {
        lines.push(trailing);
        if (threads <= 1 && lines.length <= records.length) {
          lastCompletedId = records[lines.length - 1].req.id;
        }
      }
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const fullStderr = stderrTruncated ? `${stderr}\n... [stderr truncated]` : stderr;
      if (signal) {
        const where = threads <= 1
          ? ` after ${lines.length}/${records.length} checks (inFlight=${records[lines.length]?.req.id ?? 'unknown'})`
          : '';
        rejectPromise(new Mismatch(
          `Candidate crashed with signal ${signal} in ${caseId}${where}: ${fullStderr.slice(0, 300)}`,
          { completed: lines.length, total: records.length, lastCompletedId, stderr: fullStderr },
        ));
        return;
      }
      if (code !== 0) {
        const where = threads <= 1
          ? ` after ${lines.length}/${records.length} checks (inFlight=${records[lines.length]?.req.id ?? 'unknown'})`
          : '';
        rejectPromise(new Mismatch(
          `Candidate exited with code ${code} in ${caseId}${where}: ${fullStderr.slice(0, 300)}`,
          { completed: lines.length, total: records.length, lastCompletedId, stderr: fullStderr },
        ));
        return;
      }
      resolvePromise({ lines, stderr: fullStderr });
    });

    child.stdin.on('error', () => {});
    let index = 0;
    const writeMore = () => {
      while (!settled && index < records.length) {
        const payload = `${JSON.stringify(records[index].req)}\n`;
        index += 1;
        if (!child.stdin.write(payload)) {
          child.stdin.once('drain', writeMore);
          return;
        }
      }
      if (!settled) child.stdin.end();
    };
    writeMore();
  });
}

function sanitizeFileToken(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'suite';
}

async function writeLogFile(fileName, content) {
  const logDir = process.env.RAA_ORACLE_LOG_DIR;
  if (!logDir) return null;
  try {
    await mkdir(logDir, { recursive: true });
    const full = join(logDir, fileName);
    await writeFile(full, content, 'utf8');
    return fileName;
  } catch (err) {
    console.error(`Cannot write oracle log ${fileName}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function runSuiteCase(binary, store, item, timeoutMs, maxFailures, checkFilter = null) {
  const gz = await store.readCase(item.file);
  if (sha256(gz) !== item.sha256) {
    throw new SetupError(`Oracle baseline integrity mismatch on ${item.file}`);
  }
  const ndjson = gunzipSync(gz).toString('utf8');
  const allRecords = ndjson.split('\n').filter(line => line.trim().length > 0).map(line => JSON.parse(line));
  if (allRecords.length !== item.checks) {
    throw new SetupError(`Oracle case ${item.id} record count ${allRecords.length} != manifest ${item.checks}`);
  }
  const records = checkFilter
    ? allRecords.filter(r => r.req.id.includes(checkFilter) || r.req.op === checkFilter)
    : allRecords;
  if (records.length === 0) return { id: item.id, status: 'skipped', count: 0, failed: 0, elapsedMs: 0 };

  const suiteTimeout = typeof item.timeoutMs === 'number' && item.timeoutMs > 0
    ? Math.min(timeoutMs, item.timeoutMs)
    : timeoutMs;
  const args = item.threads > 1 ? ['--threads', String(item.threads)] : [];
  const started = Date.now();
  let run;
  try {
    run = await executeCandidateStream(binary, args, records, suiteTimeout, item.id, item.threads);
    if (item.threads > 1) {
      const second = await executeCandidateStream(binary, args, records, suiteTimeout, item.id, item.threads);
      if (second.lines.length !== run.lines.length || second.lines.some((line, idx) => line !== run.lines[idx])) {
        throw new Mismatch(`Case ${item.id}: nondeterministic output across two --threads ${item.threads} runs`);
      }
      const single = await executeCandidateStream(binary, [], records, suiteTimeout, item.id, 1);
      if (single.lines.length !== run.lines.length || single.lines.some((line, idx) => line !== run.lines[idx])) {
        throw new Mismatch(`Case ${item.id}: --threads ${item.threads} output diverges from --threads 1 output`);
      }
    }
  } catch (error) {
    if (error instanceof Mismatch && error.detail?.stderr) {
      const stderrFile = await writeLogFile(`${sanitizeFileToken(item.id)}.stderr.log`, error.detail.stderr);
      if (stderrFile) error.detail.stderrFile = stderrFile;
    }
    throw error;
  }
  const elapsedMs = Date.now() - started;

  const { lines } = run;
  if (lines.length !== records.length) {
    throw new Mismatch(
      `Case ${item.id}: expected ${records.length} NDJSON responses, got ${lines.length}`,
      { completed: lines.length, total: records.length },
    );
  }

  const failures = [];
  for (let i = 0; i < records.length; i += 1) {
    let actual;
    try { actual = JSON.parse(lines[i]); }
    catch (err) {
      throw new Mismatch(
        `Case ${item.id} check ${records[i].req.id} (line ${i + 1}): malformed JSON response (${err.message})`,
      );
    }
    const cmp = compareResponse(records[i].req, actual, records[i].expected);
    if (!cmp.ok) {
      failures.push({
        id: records[i].req.id,
        op: records[i].req.op,
        reason: cmp.reason,
        req: truncateForLog(records[i].req),
        actual: truncateForLog(actual),
        expected: truncateForLog(records[i].expected),
      });
    }
  }

  if (failures.length > 0) {
    const jsonl = `${failures.map(f => JSON.stringify(f)).join('\n')}\n`;
    const failuresFile = await writeLogFile(`${sanitizeFileToken(item.id)}.failures.jsonl`, jsonl);
    const sample = failures.slice(0, maxFailures).map(f => `${f.id} [${f.op}]: ${f.reason}`);
    const more = failures.length > sample.length ? `\n... +${failures.length - sample.length} more` : '';
    const logHint = failuresFile ? ` (details: ${failuresFile})` : '';
    throw new Mismatch(
      `${failures.length}/${records.length} failed in ${item.id} (${elapsedMs}ms)${logHint}:\n${sample.join('\n')}${more}`,
      { failed: failures.length, total: records.length, elapsedMs, failuresFile },
    );
  }

  return {
    id: item.id,
    status: 'passed',
    count: records.length,
    failed: 0,
    elapsedMs,
    message: `PASS [${item.id}]: ${records.length} checks (${elapsedMs}ms${item.threads > 1 ? `, ${item.threads}t x2 + 1t` : ''})`,
  };
}

async function runPool(items, concurrency, worker) {
  const results = Array.from({ length: items.length });
  let nextIndex = 0;
  const runWorker = async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await worker(items[idx], idx);
    }
  };
  const count = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
}

async function runSelectedSuites(binary, store, selected, timeoutMs, maxFailures, concurrency, checkFilter = null) {
  const singleThreaded = [];
  const multiThreaded = [];
  for (let i = 0; i < selected.length; i += 1) {
    if (selected[i].threads > 1) multiThreaded.push({ item: selected[i], order: i });
    else singleThreaded.push({ item: selected[i], order: i });
  }

  const executeOne = async ({ item }) => {
    const started = Date.now();
    try {
      return await runSuiteCase(binary, store, item, timeoutMs, maxFailures, checkFilter);
    } catch (error) {
      if (error instanceof SetupError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const detail = error instanceof Mismatch ? error.detail : {};
      return {
        id: item.id,
        status: 'failed',
        count: detail.total ?? item.checks,
        failed: detail.failed ?? 1,
        elapsedMs: detail.elapsedMs ?? (Date.now() - started),
        message,
        failuresFile: detail.failuresFile ?? undefined,
        stderrFile: detail.stderrFile ?? undefined,
      };
    }
  };

  const outcomes = Array.from({ length: selected.length });
  if (singleThreaded.length > 0) {
    const singleResults = await runPool(singleThreaded, concurrency, executeOne);
    for (let i = 0; i < singleThreaded.length; i += 1) {
      outcomes[singleThreaded[i].order] = singleResults[i];
    }
  }
  for (const entry of multiThreaded) {
    outcomes[entry.order] = await executeOne(entry);
  }

  let totalChecks = 0;
  let passedSuites = 0;
  const failures = [];
  for (const outcome of outcomes) {
    if (outcome.status === 'skipped') continue;
    if (outcome.status === 'passed') {
      console.log(outcome.message);
      totalChecks += outcome.count;
      passedSuites += 1;
    } else {
      failures.push(outcome);
    }
  }

  const ranSuites = passedSuites + failures.length;
  if (checkFilter && ranSuites === 0) {
    throw new SetupError(`Oracle filter '${checkFilter}' matched zero checks`);
  }

  const summaryPayload = {
    protocol: PROTOCOL_VERSION,
    filter: checkFilter,
    passedSuites,
    failedSuites: failures.length,
    ranSuites,
    passingChecks: totalChecks,
    suites: outcomes
      .filter(o => o.status !== 'skipped')
      .map(({ id, status, count, failed, elapsedMs, failuresFile, stderrFile }) => ({
        id,
        status,
        checks: count,
        failed,
        elapsedMs,
        ...(failuresFile ? { failuresFile } : {}),
        ...(stderrFile ? { stderrFile } : {}),
      })),
  };
  await writeLogFile('summary.json', `${JSON.stringify(summaryPayload, null, 2)}\n`);

  const maxPrintedSuites = failures.length > 6 ? 6 : failures.length;
  for (let i = 0; i < maxPrintedSuites; i += 1) {
    console.error(`FAIL [${failures[i].id}]: ${failures[i].message}`);
  }
  if (failures.length > maxPrintedSuites) {
    const rest = failures.slice(maxPrintedSuites).map(f => `${f.id}(${f.failed})`).join(', ');
    console.error(`... ${failures.length - maxPrintedSuites} more failing suites: ${rest}`);
  }

  console.log(`Oracle summary: ${passedSuites} passed, ${failures.length} failed (${ranSuites} suites, ${totalChecks} passing checks)`);
  if (failures.length > 0) {
    const failedIds = failures.map(f => f.id).join(', ');
    throw new Mismatch(`${failures.length} suite(s) failed: ${failedIds}`);
  }
}

async function capture(options) {
  const baseline = resolve(optionString(options.baseline, 'baseline'));
  const bundle = resolveDefaultBundle(options);
  if (!await fileExists(bundle)) throw new SetupError(`Oracle bundle not found: ${bundle}`);
  const store = await openBaselineFromBundle(bundle);
  await mkdir(join(baseline, 'cases'), { recursive: true });
  for (const item of store.manifest.cases) {
    const data = await store.readCase(item.file);
    if (sha256(data) !== item.sha256) {
      throw new SetupError(`Corrupt baseline payload for ${item.id}`);
    }
    await writeFile(join(baseline, item.file), data);
  }
  await writeFile(join(baseline, 'manifest.json'), store.entries.get('manifest.json'));
  await writeFile(join(baseline, 'bundle.sha256'), `${store.digest}\n`, 'utf8');
  console.log(`Imported verified GEOS ${GEOS_PINNED_VERSION} C++ control baseline (${store.manifest.provenance.totalChecks} checks, sha256=${store.digest})`);
}

function selectTargetCases(manifest, options) {
  if (options.case) {
    const found = manifest.cases.find(c => c.id === options.case);
    if (!found) throw new SetupError(`Unknown oracle case: ${options.case}`);
    return { selected: [found], checkFilter: null };
  }
  const filter = (options.filter ?? process.env.RAA_ORACLE_FILTER ?? '').trim();
  if (!filter) return { selected: manifest.cases, checkFilter: null };
  const exactSuite = manifest.cases.find(c => c.id === filter);
  if (exactSuite) return { selected: [exactSuite], checkFilter: null };
  const units = manifest.units ?? {};
  if (Object.hasOwn(units, filter)) {
    const selected = units[filter].map(id => {
      const found = manifest.cases.find(c => c.id === id);
      if (!found) throw new SetupError(`Oracle unit ${filter} references missing case: ${id}`);
      return found;
    });
    return { selected, checkFilter: null };
  }
  return { selected: manifest.cases, checkFilter: filter };
}

function defaultConcurrency() {
  return Math.min(4, Math.max(1, availableParallelism()));
}

async function runVerification(options, store) {
  const target = resolve(optionString(options.target ?? process.env.RAA_TARGET_PATH, 'target'));
  const profile = parseProfile(options.profile);
  const timeoutMs = parsePositiveInt(options.timeout, 'timeout', 300_000);
  const maxFailures = parsePositiveInt(options['max-failures'], 'max-failures', 5);
  const concurrency = parsePositiveInt(options.concurrency, 'concurrency', defaultConcurrency());
  const binary = await candidateBinary(target, options.binary, profile);
  verifyBinaryProtocol(binary, timeoutMs);

  const { selected, checkFilter } = selectTargetCases(store.manifest, options);
  await runSelectedSuites(binary, store, selected, timeoutMs, maxFailures, concurrency, checkFilter);
}

async function differential(options) {
  const baseline = resolve(optionString(options.baseline, 'baseline'));
  const store = await openBaselineFromDir(baseline);
  await runVerification(options, store);
}

async function verify(options) {
  const store = await openBaseline(options);
  await runVerification(options, store);
}

async function runUnit(options) {
  const target = resolve(optionString(options.target ?? process.env.RAA_TARGET_PATH, 'target'));
  const profile = parseProfile(options.profile);
  const store = await openBaseline(options);
  const unitId = options.unit ?? options.slice;
  if (!unitId) throw new SetupError('Missing required option: unit');
  const units = store.manifest.units ?? {};
  if (!Object.hasOwn(units, unitId)) {
    throw new SetupError(`Unknown oracle unit: ${unitId}; defined units: ${Object.keys(units).join(', ')}`);
  }
  const selected = units[unitId].map(id => {
    const found = store.manifest.cases.find(c => c.id === id);
    if (!found) throw new SetupError(`Oracle unit ${unitId} references missing case: ${id}`);
    return found;
  });
  const timeoutMs = parsePositiveInt(options.timeout, 'timeout', 300_000);
  const maxFailures = parsePositiveInt(options['max-failures'], 'max-failures', 5);
  const concurrency = parsePositiveInt(options.concurrency, 'concurrency', defaultConcurrency());
  const binary = await candidateBinary(target, options.binary, profile);
  verifyBinaryProtocol(binary, timeoutMs);

  await runSelectedSuites(binary, store, selected, timeoutMs, maxFailures, concurrency);
}

async function listSuites(options) {
  const store = await openBaseline(options);
  const { selected, checkFilter } = selectTargetCases(store.manifest, options);
  const totalChecks = selected.reduce((sum, item) => sum + item.checks, 0);
  console.log(`GEOS ${store.manifest.reference.version} (${store.manifest.protocol}) - ${selected.length} suites, ${totalChecks} checks${checkFilter ? ` (filter: ${checkFilter})` : ''}`);
  for (const item of selected) {
    console.log(`  ${item.id}  checks=${item.checks}  threads=${item.threads}  category=${item.category}`);
  }
  console.log(`Units: ${Object.keys(store.manifest.units ?? {}).join(', ')}`);
}

async function main() {
  const raw = process.argv.slice(2);
  const command = raw[0];
  if (!command || command === '--help') { console.log(usage()); return; }
  const parsed = parseArgs({ args: raw.slice(1), options: flags, allowPositionals: true });
  const options = parsed.values;
  if (options.help) { console.log(usage()); return; }
  if (command === 'verify') await verify(options);
  else if (command === 'capture') await capture(options);
  else if (command === 'differential') await differential(options);
  else if (command === 'unit' || command === 'slice') await runUnit(options);
  else if (command === 'list') await listSuites(options);
  else throw new SetupError(`Unknown command: ${command}`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof Error && 'exitCode' in error ? error.exitCode : 2;
}
