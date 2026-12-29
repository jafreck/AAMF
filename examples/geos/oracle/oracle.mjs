#!/usr/bin/env node
import { constants, existsSync } from 'node:fs';
import { access, appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  GEOS_PINNED_COMMIT, GEOS_PINNED_VERSION, PROTOCOL_VERSION,
  compareResponse, sha256,
} from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const RUNNER_BIN_NAME = 'geos-oracle-runner';

class Mismatch extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 1;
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
  case: { type: 'string' },
  filter: { type: 'string' },
  binary: { type: 'string' },
  assets: { type: 'string' },
  'max-failures': { type: 'string', default: '20' },
  help: { type: 'boolean' },
};

function usage() {
  return [
    'oracle.mjs <verify|capture|differential|unit|slice> [options]',
    '  verify --target <dir> [--bundle <tar>] [--baseline <dir>] [--profile <debug|release>] [--case <id>] [--filter <str>] [--binary <path>]',
    '  capture --bundle <tar> --baseline <dir>',
    '  differential --target <dir> --baseline <dir> [--profile <debug|release>] [--case <id>] [--filter <str>] [--binary <path>]',
    '  unit --unit <id> --target <dir> --baseline <dir> [--profile <debug|release>] [--binary <path>]',
    '  slice --slice <id> --target <dir> --baseline <dir> [--profile <debug|release>] [--binary <path>]',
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

function resolveTarCommand() {
  if (process.platform === 'darwin' && existsSync('/usr/bin/tar')) return '/usr/bin/tar';
  return 'tar';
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

async function loadManifest(baseline) {
  let raw;
  try { raw = await readFile(join(baseline, 'manifest.json'), 'utf8'); }
  catch (error) { throw new SetupError(`Cannot read oracle manifest.json: ${error.message}`); }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (error) { throw new SetupError(`Invalid oracle manifest.json: ${error.message}`); }
  return validateManifest(parsed);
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
      await access(candidate, constants.X_OK);
      return candidate;
    } catch { continue; }
  }
  throw new SetupError(`Missing ${RUNNER_BIN_NAME} (${profile}) executable; tried ${candidates.join(', ')}`);
}

function verifyBinaryProtocol(binary, timeoutMs) {
  const res = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: Math.min(timeoutMs, 30_000) });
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

function executeCandidateStream(binary, args, ndjsonInput, timeoutMs, caseId) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      rejectPromise(new Mismatch(`Candidate timed out after ${timeoutMs}ms in case ${caseId}`));
    }, timeoutMs);

    child.stdout.on('data', chunk => stdoutChunks.push(chunk));
    child.stderr.on('data', chunk => stderrChunks.push(chunk));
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
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (signal) {
        rejectPromise(new Mismatch(`Candidate crashed with signal ${signal} in ${caseId}: ${stderr.slice(0, 400)}`));
        return;
      }
      if (code !== 0) {
        rejectPromise(new Mismatch(`Candidate exited with code ${code} in ${caseId}: ${stderr.slice(0, 400)}`));
        return;
      }
      resolvePromise({ stdout, stderr });
    });

    child.stdin.on('error', () => {});
    child.stdin.end(ndjsonInput);
  });
}

async function appendFailureLog(entry) {
  const logDir = process.env.RAA_ORACLE_LOG_DIR;
  if (!logDir) return;
  try {
    await appendFile(join(logDir, 'failures.log'), `${entry}\n`, 'utf8');
  } catch (err) {
    console.error(`Cannot write oracle failure log: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function runSuiteCase(binary, baseline, item, timeoutMs, maxFailures, checkFilter = null) {
  const filePath = join(baseline, item.file);
  let gz;
  try { gz = await readFile(filePath); }
  catch (err) { throw new SetupError(`Cannot read oracle case file ${item.file}: ${err.message}`); }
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
  if (records.length === 0) return { passed: true, skipped: true, count: 0 };

  const suiteTimeout = typeof item.timeoutMs === 'number' && item.timeoutMs > 0
    ? Math.min(timeoutMs, item.timeoutMs)
    : timeoutMs;
  const input = `${records.map(r => JSON.stringify(r.req)).join('\n')}\n`;
  const args = item.threads > 1 ? ['--threads', String(item.threads)] : [];
  const started = Date.now();
  const { stdout } = await executeCandidateStream(binary, args, input, suiteTimeout, item.id);
  if (item.threads > 1) {
    const second = await executeCandidateStream(binary, args, input, suiteTimeout, item.id);
    if (second.stdout !== stdout) {
      throw new Mismatch(`Case ${item.id}: nondeterministic output across two --threads ${item.threads} runs`);
    }
  }
  const elapsedMs = Date.now() - started;

  const lines = stdout.split('\n').filter(line => line.trim().length > 0);
  if (lines.length !== records.length) {
    throw new Mismatch(`Case ${item.id}: expected ${records.length} NDJSON responses, got ${lines.length}`);
  }

  const allFailures = [];
  for (let i = 0; i < records.length; i += 1) {
    let actual;
    try { actual = JSON.parse(lines[i]); }
    catch (err) {
      throw new Mismatch(`Case ${item.id} line ${i + 1}: malformed JSON response (${err.message})`);
    }
    const cmp = compareResponse(records[i].req, actual, records[i].expected);
    if (!cmp.ok) {
      allFailures.push(`${records[i].req.id} [${records[i].req.op}]: ${cmp.reason}`);
    }
  }

  if (allFailures.length > 0) {
    await appendFailureLog(`=== ${item.id} (${allFailures.length}/${records.length} failed, ${elapsedMs}ms) ===\n${allFailures.join('\n')}`);
    const sample = allFailures.slice(0, maxFailures);
    const more = allFailures.length > sample.length ? `\n... and ${allFailures.length - sample.length} more` : '';
    throw new Mismatch(`${allFailures.length}/${records.length} check(s) failed in ${item.id} (${elapsedMs}ms):\n${sample.join('\n')}${more}`);
  }

  return {
    passed: true,
    skipped: false,
    message: `PASS [${item.id}]: ${records.length} checks matched (${elapsedMs}ms${item.threads > 1 ? `, ${item.threads} threads x2` : ''})`,
    count: records.length,
  };
}

async function runSelectedSuites(binary, baseline, selected, timeoutMs, maxFailures, checkFilter = null) {
  let totalChecks = 0;
  let passedSuites = 0;
  const failures = [];
  for (const item of selected) {
    try {
      const res = await runSuiteCase(binary, baseline, item, timeoutMs, maxFailures, checkFilter);
      if (!res.skipped) {
        console.log(res.message);
        totalChecks += res.count;
        passedSuites += 1;
      }
    } catch (error) {
      if (error instanceof SetupError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      failures.push({ id: item.id, message });
      console.error(`FAIL [${item.id}]: ${message}`);
    }
  }
  const ranSuites = passedSuites + failures.length;
  if (checkFilter && ranSuites === 0) {
    throw new SetupError(`Oracle filter '${checkFilter}' matched zero checks`);
  }
  console.log(`Oracle summary: ${passedSuites} passed, ${failures.length} failed (${ranSuites} suites, ${totalChecks} passing checks)`);
  if (failures.length > 0) {
    const failedIds = failures.map(f => f.id).join(', ');
    throw new Mismatch(`${failures.length} suite(s) failed: ${failedIds}`);
  }
}

async function capture(options) {
  const baseline = resolve(optionString(options.baseline, 'baseline'));
  const assets = resolve(options.assets ?? process.env.RAA_ORACLE_ASSETS ?? process.env.AAMF_ORACLE_ASSETS ?? here);
  const bundle = resolve(options.bundle ?? join(assets, 'baseline.tar'));
  await mkdir(baseline, { recursive: true });
  if (!await fileExists(bundle)) throw new SetupError(`Oracle bundle not found: ${bundle}`);
  const digest = sha256(await readFile(bundle));
  const result = spawnSync(resolveTarCommand(), ['-m', '-xf', bundle, '-C', baseline], { encoding: 'utf8' });
  if (result.status !== 0) throw new SetupError(result.stderr.trim() || 'Cannot extract oracle bundle');
  const manifest = await loadManifest(baseline);
  for (const item of manifest.cases) {
    const data = await readFile(join(baseline, item.file));
    if (sha256(data) !== item.sha256) {
      throw new SetupError(`Corrupt baseline payload for ${item.id}`);
    }
  }
  await writeFile(join(baseline, 'bundle.sha256'), `${digest}\n`, 'utf8');
  console.log(`Imported verified GEOS ${GEOS_PINNED_VERSION} C++ control baseline (${manifest.provenance.totalChecks} checks, sha256=${digest})`);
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

async function differential(options) {
  const target = resolve(optionString(options.target ?? process.env.RAA_TARGET_PATH, 'target'));
  const baseline = resolve(optionString(options.baseline, 'baseline'));
  const profile = parseProfile(options.profile);
  const manifest = await loadManifest(baseline);
  const timeoutMs = Number(options.timeout);
  const maxFailures = Math.max(1, Number(options['max-failures']));
  const binary = await candidateBinary(target, options.binary, profile);
  verifyBinaryProtocol(binary, timeoutMs);

  const { selected, checkFilter } = selectTargetCases(manifest, options);
  await runSelectedSuites(binary, baseline, selected, timeoutMs, maxFailures, checkFilter);
}

async function verify(options) {
  if (options.baseline) {
    await differential(options);
    return;
  }
  const tempBaseline = await mkdtemp(join(tmpdir(), 'geos-oracle-baseline-'));
  try {
    await capture({ ...options, baseline: tempBaseline });
    await differential({ ...options, baseline: tempBaseline });
  } finally {
    await rm(tempBaseline, { recursive: true, force: true });
  }
}

async function runUnit(options) {
  const target = resolve(optionString(options.target ?? process.env.RAA_TARGET_PATH, 'target'));
  const baseline = resolve(optionString(options.baseline, 'baseline'));
  const profile = parseProfile(options.profile);
  const manifest = await loadManifest(baseline);
  const unitId = options.unit ?? options.slice;
  if (!unitId) throw new SetupError('Missing required option: unit');
  const units = manifest.units ?? {};
  if (!Object.hasOwn(units, unitId)) {
    throw new SetupError(`Unknown oracle unit: ${unitId}; defined units: ${Object.keys(units).join(', ')}`);
  }
  const caseIds = units[unitId];
  const selected = caseIds.map(id => {
    const found = manifest.cases.find(c => c.id === id);
    if (!found) throw new SetupError(`Oracle unit ${unitId} references missing case: ${id}`);
    return found;
  });
  const timeoutMs = Number(options.timeout);
  const maxFailures = Math.max(1, Number(options['max-failures']));
  const binary = await candidateBinary(target, options.binary, profile);
  verifyBinaryProtocol(binary, timeoutMs);

  await runSelectedSuites(binary, baseline, selected, timeoutMs, maxFailures);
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
  else throw new SetupError(`Unknown command: ${command}`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof Error && 'exitCode' in error ? error.exitCode : 2;
}
