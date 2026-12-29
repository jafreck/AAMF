#!/usr/bin/env node
import { constants, existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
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
  constructor(message, details = {}) {
    super(message);
    this.exitCode = 1;
    this.caseId = details.caseId;
    this.checkId = details.checkId;
    this.op = details.op;
    this.units = details.units ?? [];
  }
}

class SetupError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 2;
  }
}

let activeTarget = null;

const flags = {
  bundle: { type: 'string' },
  baseline: { type: 'string' },
  target: { type: 'string' },
  unit: { type: 'string' },
  slice: { type: 'string' },
  package: { type: 'string' },
  'unit-path': { type: 'string' },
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
    '  verify --target <dir> [--bundle <tar>] [--baseline <dir>] [--case <id>] [--filter <str>] [--binary <path>]',
    '  capture --bundle <tar> --baseline <dir>',
    '  differential --target <dir> --baseline <dir> [--case <id>] [--filter <str>] [--binary <path>]',
    '  unit --unit <id> --target <dir> --baseline <dir> [--binary <path>]',
    '  slice --slice <id> --target <dir> --baseline <dir> [--binary <path>]',
  ].join('\n');
}

function optionString(input, name) {
  if (!input) throw new SetupError(`Missing required option: ${name}`);
  return input;
}

function resolveTarCommand() {
  if (process.platform === 'darwin' && existsSync('/usr/bin/tar')) return '/usr/bin/tar';
  return 'tar';
}

async function fileExists(path) {
  try { await access(path, constants.F_OK); return true; } catch { return false; }
}

function stripTomlComment(line) {
  let quote = null;
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index];
    if (quote) {
      if (ch === '\\' && quote === '"') index += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, index);
  }
  return line;
}

function workspaceMembers(manifest) {
  const members = [];
  let inWorkspace = false;
  let inMembers = false;
  for (const raw of manifest.split(/\r?\n/)) {
    const line = stripTomlComment(raw).trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      inWorkspace = line === '[workspace]';
      inMembers = false;
      continue;
    }
    if (!inWorkspace) continue;
    if (!inMembers) {
      const m = /^members\s*=\s*\[(.*)$/.exec(line);
      if (!m) continue;
      inMembers = true;
      for (const s of m[1].matchAll(/"([^"]+)"|'([^']+)'/g)) members.push(s[1] ?? s[2]);
      if (m[1].includes(']')) inMembers = false;
      continue;
    }
    for (const s of line.matchAll(/"([^"]+)"|'([^']+)'/g)) members.push(s[1] ?? s[2]);
    if (line.includes(']')) inMembers = false;
  }
  return members;
}

function normalizeRepoPath(value) {
  const parts = [];
  for (const part of String(value ?? '').replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return null;
    parts.push(part);
  }
  return parts.length ? parts.join('/') : null;
}

async function existingRepoPath(target, targetReal, relPath) {
  const normalized = normalizeRepoPath(relPath);
  if (!normalized) return null;
  const full = join(target, normalized);
  try {
    const real = await realpath(full);
    if (real !== targetReal && !real.startsWith(`${targetReal}${sep}`)) return null;
    return relative(targetReal, real).split(sep).join('/');
  } catch { return null; }
}

async function expandWorkspaceMember(target, pattern) {
  if (!pattern.endsWith('/*')) return [pattern];
  const base = pattern.slice(0, -2);
  try {
    const entries = await readdir(join(target, base), { withFileTypes: true });
    return entries.filter(e => e.isDirectory()).map(e => `${base}/${e.name}`).sort();
  } catch { return []; }
}

function dirTokens(dir) {
  return dir.toLowerCase().split(/[-_/]+/).filter(Boolean);
}

function hintTokensFor(unitHints) {
  const set = new Set(['oracle', 'runner', 'cli']);
  for (const raw of unitHints) {
    const h = String(raw ?? '').toLowerCase();
    set.add(h);
    if (h === 'capi') set.add('api');
    if (h === 'overlay' || h === 'relate' || h === 'buffer' || h === 'algo' || h === 'valid' || h === 'noding') {
      set.add('math');
      set.add('geom');
    }
  }
  return set;
}

async function repairPathsFor(target, unitHints = []) {
  let targetReal;
  try {
    const s = await stat(target);
    if (!s.isDirectory()) return [];
    targetReal = await realpath(target);
  } catch { return []; }

  const allPaths = [];
  const hintedPaths = [];
  const add = async (list, value) => {
    const existing = await existingRepoPath(target, targetReal, value);
    if (existing && !list.includes(existing)) list.push(existing);
  };

  let manifest = null;
  try { manifest = await readFile(join(target, 'Cargo.toml'), 'utf8'); } catch { manifest = null; }
  const memberDirs = [];
  if (manifest !== null) {
    await add(allPaths, 'Cargo.toml');
    await add(allPaths, 'Cargo.lock');
    for (const raw of workspaceMembers(manifest)) {
      for (const expanded of await expandWorkspaceMember(target, raw)) {
        const dir = await existingRepoPath(target, targetReal, expanded);
        if (!dir) continue;
        memberDirs.push(dir);
        await add(allPaths, dir);
        await add(allPaths, `${dir}/Cargo.toml`);
      }
    }
    const uncommented = manifest.split(/\r?\n/).map(stripTomlComment).join('\n');
    if (/^\s*\[package\]\s*$/m.test(uncommented)) {
      await add(allPaths, 'src');
    }
  }

  if (unitHints.length > 0 && memberDirs.length > 0) {
    const allowed = hintTokensFor(unitHints);
    for (const dir of memberDirs) {
      const tokens = dirTokens(dir);
      if (tokens.some(t => allowed.has(t))) {
        await add(hintedPaths, dir);
        await add(hintedPaths, `${dir}/Cargo.toml`);
      }
    }
  }
  if (hintedPaths.length > 0) return hintedPaths;
  if (allPaths.length > 0) return allPaths;

  for (const fallback of ['crates', 'src', 'lib']) await add(allPaths, fallback);
  return allPaths;
}

function findingId(error) {
  const parts = ['oracle-mismatch'];
  if (error.caseId) parts.push(error.caseId);
  if (error.op) parts.push(error.op);
  const cleaned = parts.join('.').replace(/[^a-zA-Z0-9_.-]+/g, '-').replace(/^[^a-zA-Z0-9]+/, '');
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(cleaned) ? cleaned : 'oracle-mismatch';
}

async function reportMismatch(error) {
  if (!activeTarget) return;
  let repairPaths = [];
  try { repairPaths = await repairPathsFor(activeTarget, error.units); }
  catch (err) { console.error(`Cannot derive repair paths: ${err.message}`); }
  const context = [error.caseId, error.checkId].filter(Boolean).join('/');
  const finding = {
    id: findingId(error),
    severity: 'major',
    category: 'behavior',
    message: `${context ? `Oracle mismatch in ${context}: ` : ''}${String(error.message ?? 'Candidate differs from GEOS C++ control').trim()}`,
  };
  if (repairPaths.length > 0) finding.repairPaths = repairPaths;
  console.log(`RAA_ORACLE_FINDINGS_V1 ${JSON.stringify({ findings: [finding] })}`);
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

async function candidateBinary(target, override) {
  const candidates = [];
  if (override) candidates.push(resolve(override));
  for (const variable of ['CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET_DIR']) {
    const dir = process.env[variable];
    if (!dir) continue;
    candidates.push(resolve(dir, 'debug', RUNNER_BIN_NAME));
    candidates.push(resolve(target, dir, 'debug', RUNNER_BIN_NAME));
    candidates.push(resolve(dir, 'release', RUNNER_BIN_NAME));
  }
  candidates.push(join(target, 'target', 'debug', RUNNER_BIN_NAME));
  candidates.push(join(target, 'debug', RUNNER_BIN_NAME));
  candidates.push(join(target, 'target', 'release', RUNNER_BIN_NAME));
  for (const candidate of candidates) {
    try {
      const s = await stat(candidate);
      if (!s.isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch { continue; }
  }
  throw new SetupError(`Missing ${RUNNER_BIN_NAME} executable; tried ${candidates.join(', ')}`);
}

function verifyBinaryProtocol(binary, timeoutMs) {
  const res = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: Math.min(timeoutMs, 30_000) });
  if (res.error) {
    if (res.error.code === 'ETIMEDOUT') {
      throw new Mismatch(`Candidate ${RUNNER_BIN_NAME} --version timed out`, {
        caseId: 'protocol-handshake',
        op: 'timeout',
        units: ['capi'],
      });
    }
    throw new SetupError(`Cannot execute ${binary}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Mismatch(`Candidate ${RUNNER_BIN_NAME} --version exited with ${res.status}: ${res.stderr.trim()}`, {
      caseId: 'protocol-handshake',
      op: 'version',
      units: ['capi'],
    });
  }
  const actual = res.stdout.trim();
  if (actual !== PROTOCOL_VERSION) {
    throw new Mismatch(`Candidate protocol mismatch: expected '${PROTOCOL_VERSION}', got '${actual}'`, {
      caseId: 'protocol-handshake',
      op: 'version',
      units: ['capi'],
    });
  }
}

function executeCandidateStream(binary, args, ndjsonInput, timeoutMs, caseId, units = []) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      rejectPromise(new Mismatch(`Candidate timed out after ${timeoutMs}ms in case ${caseId}`, {
        caseId,
        op: 'timeout',
        units,
      }));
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
        rejectPromise(new Mismatch(`Candidate crashed with signal ${signal} in ${caseId}: ${stderr.slice(0, 400)}`, {
          caseId,
          op: 'crash',
          units,
        }));
        return;
      }
      if (code !== 0) {
        rejectPromise(new Mismatch(`Candidate exited with code ${code} in ${caseId}: ${stderr.slice(0, 400)}`, {
          caseId,
          op: 'exit',
          units,
        }));
        return;
      }
      resolvePromise({ stdout, stderr });
    });

    child.stdin.on('error', () => {});
    child.stdin.end(ndjsonInput);
  });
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
  if (records.length === 0) return { message: null, count: 0 };

  const input = `${records.map(r => JSON.stringify(r.req)).join('\n')}\n`;
  const args = item.threads > 1 ? ['--threads', String(item.threads)] : [];
  const started = Date.now();
  const { stdout } = await executeCandidateStream(binary, args, input, timeoutMs, item.id, item.units);
  if (item.threads > 1) {
    const second = await executeCandidateStream(binary, args, input, timeoutMs, item.id, item.units);
    if (second.stdout !== stdout) {
      throw new Mismatch(`Case ${item.id}: nondeterministic output across two --threads ${item.threads} runs`, {
        caseId: item.id,
        op: 'determinism',
        units: item.units,
      });
    }
  }
  const elapsedMs = Date.now() - started;

  const lines = stdout.split('\n').filter(line => line.trim().length > 0);
  if (lines.length !== records.length) {
    throw new Mismatch(`Case ${item.id}: expected ${records.length} NDJSON responses, got ${lines.length}`, {
      caseId: item.id,
      op: records[0]?.req?.op ?? 'batch',
      units: item.units,
    });
  }

  const failures = [];
  let firstFailure = null;
  for (let i = 0; i < records.length; i += 1) {
    let actual;
    try { actual = JSON.parse(lines[i]); }
    catch (err) {
      throw new Mismatch(`Case ${item.id} line ${i + 1}: malformed JSON response (${err.message})`, {
        caseId: item.id,
        checkId: records[i].req.id,
        op: records[i].req.op,
        units: item.units,
      });
    }
    const cmp = compareResponse(records[i].req, actual, records[i].expected);
    if (!cmp.ok) {
      if (!firstFailure) {
        firstFailure = { req: records[i].req, reason: cmp.reason };
      }
      if (failures.length < maxFailures) {
        failures.push(`${records[i].req.id} [${records[i].req.op}]: ${cmp.reason}`);
      }
    }
  }

  if (firstFailure) {
    const summary = `${failures.length}${failures.length >= maxFailures ? '+' : ''} check(s) failed in ${item.id}:\n${failures.join('\n')}`;
    throw new Mismatch(summary, {
      caseId: item.id,
      checkId: firstFailure.req.id,
      op: firstFailure.req.op,
      units: item.units,
    });
  }

  return {
    message: `${item.id}: ${records.length} checks matched (${elapsedMs}ms${item.threads > 1 ? `, ${item.threads} threads x2` : ''})`,
    count: records.length,
  };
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
  const manifest = await loadManifest(baseline);
  const timeoutMs = Number(options.timeout);
  const maxFailures = Math.max(1, Number(options['max-failures']));
  const binary = await candidateBinary(target, options.binary);
  verifyBinaryProtocol(binary, timeoutMs);

  const { selected, checkFilter } = selectTargetCases(manifest, options);
  const messages = [];
  let totalChecks = 0;
  let ranSuites = 0;
  for (const item of selected) {
    const res = await runSuiteCase(binary, baseline, item, timeoutMs, maxFailures, checkFilter);
    if (res.count > 0) {
      messages.push(res.message);
      totalChecks += res.count;
      ranSuites += 1;
    }
  }
  if (checkFilter && totalChecks === 0) {
    throw new SetupError(`Oracle filter '${checkFilter}' matched zero checks`);
  }
  messages.push(`Total: ${ranSuites} suites, ${totalChecks} checks matched`);
  console.log(messages.join('\n'));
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
  const binary = await candidateBinary(target, options.binary);
  verifyBinaryProtocol(binary, timeoutMs);

  const messages = [];
  let totalChecks = 0;
  for (const item of selected) {
    const res = await runSuiteCase(binary, baseline, item, timeoutMs, maxFailures);
    messages.push(res.message);
    totalChecks += res.count;
  }
  messages.push(`Unit ${unitId}: ${selected.length} suites, ${totalChecks} checks matched`);
  console.log(messages.join('\n'));
}

async function main() {
  const raw = process.argv.slice(2);
  const command = raw[0];
  if (!command || command === '--help') { console.log(usage()); return; }
  const parsed = parseArgs({ args: raw.slice(1), options: flags, allowPositionals: true });
  const options = parsed.values;
  if (options.help) { console.log(usage()); return; }
  const targetOpt = options.target ?? process.env.RAA_TARGET_PATH;
  if (typeof targetOpt === 'string') activeTarget = resolve(targetOpt);
  if (command === 'verify') await verify(options);
  else if (command === 'capture') await capture(options);
  else if (command === 'differential') await differential(options);
  else if (command === 'unit' || command === 'slice') await runUnit(options);
  else throw new SetupError(`Unknown command: ${command}`);
}

try {
  await main();
} catch (error) {
  if (error instanceof Mismatch) await reportMismatch(error);
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof Error && 'exitCode' in error ? error.exitCode : 2;
}
