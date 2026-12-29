#!/usr/bin/env node
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import {
  GEOS_PINNED_COMMIT, GEOS_PINNED_VERSION, PROTOCOL_VERSION,
  compareGeometries, compareNumbers, sha256,
} from '../lib.mjs';
import { SUITE_METADATA, UNIT_MAP, buildCapiSuites, discoverXmlSuites } from '../suites.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith('--')) throw new Error(`Unexpected argument: ${key}`);
    if (key === '--skip-build') { result.skipBuild = true; continue; }
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`Missing value for ${key}`);
    result[key.slice(2)] = value;
    index += 1;
  }
  return result;
}

function requireOption(args, name) {
  if (!args[name]) throw new Error(`Missing --${name}`);
  return args[name];
}

function resolveTarCommand() {
  if (process.platform === 'darwin' && existsSync('/usr/bin/tar')) return '/usr/bin/tar';
  return 'tar';
}

function hasCommand(cmd) {
  const res = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
  return !res.error && res.status === 0;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', stdio: 'pipe', maxBuffer: 256 * 1024 * 1024, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status}):\n${result.stderr}\n${result.stdout}`);
  }
  return result;
}

function runControlBatch(binary, requests, threads = 1) {
  const input = `${requests.map(r => JSON.stringify(r)).join('\n')}\n`;
  const args = threads > 1 ? ['--threads', String(threads)] : [];
  const result = spawnSync(binary, args, {
    encoding: 'utf8',
    input,
    maxBuffer: 256 * 1024 * 1024,
    timeout: 600_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`GeosControl failed (${result.status}): ${result.stderr}`);
  }
  const lines = result.stdout.split('\n').filter(line => line.trim().length > 0);
  if (lines.length !== requests.length) {
    throw new Error(`GeosControl returned ${lines.length} lines for ${requests.length} requests`);
  }
  return lines.map(line => JSON.parse(line));
}

function convertHexWkbToWkt(binary, hexwkb) {
  const res = runControlBatch(binary, [{
    id: 'hex-convert',
    op: 'wkt_roundtrip',
    a: hexwkb,
    formatA: 'hexwkb',
    params: { outputDim: 4, trim: true, roundingPrecision: 16 },
  }], 1)[0];
  if (!res.ok) throw new Error(`Failed converting XML expected HEXWKB: ${res.error}`);
  return res.value;
}

function verifyXmlAgreement(binary, req, resp, xmlExpected) {
  const op = req.op.toLowerCase();
  if (xmlExpected.toLowerCase() === 'exception') {
    if (resp.ok) throw new Error(`XML expected exception for ${req.id}, got ok=true`);
    return;
  }
  if (!resp.ok) {
    throw new Error(`XML test ${req.id} failed in C++ control: ${resp.error}`);
  }
  if (op === 'overlayareatest') {
    const expectedBool = xmlExpected.toLowerCase() === 'true';
    if (resp.value?.valid !== expectedBool || resp.outputValid === false) {
      throw new Error(`XML overlayareatest mismatch for ${req.id}: ${JSON.stringify(resp)}`);
    }
    return;
  }
  if (op === 'areatest') {
    const tol = Number(xmlExpected);
    if (!(Number(resp.value?.score) <= tol) || resp.outputValid === false) {
      throw new Error(`XML areatest ${req.id} exceeded tolerance ${tol}: ${JSON.stringify(resp)}`);
    }
    return;
  }
  if (resp.kind === 'bool') {
    const expectedBool = xmlExpected.toLowerCase() === 'true';
    if (resp.value !== expectedBool) {
      throw new Error(`XML bool mismatch for ${req.id}: actual=${resp.value} expected=${expectedBool}`);
    }
    return;
  }
  if (resp.kind === 'number') {
    const lower = xmlExpected.toLowerCase();
    let exp = lower === 'nan' ? 'NaN' : lower === 'inf' ? 'Inf' : Number(xmlExpected);
    if (op === 'minclearance' && typeof exp === 'number' && exp > 1e300) {
      exp = 'Inf';
    }
    if (!compareNumbers(resp.value, exp, 1e-3, 1e-9)) {
      throw new Error(`XML number mismatch for ${req.id}: actual=${resp.value} expected=${xmlExpected}`);
    }
    return;
  }
  if (resp.kind === 'geometry') {
    if (resp.outputValid === false) {
      throw new Error(`XML output invalid for ${req.id}: ${resp.wkt}`);
    }
    const expectedWkt = xmlExpected.startsWith('0') ? convertHexWkbToWkt(binary, xmlExpected) : xmlExpected;
    const mode = op === 'buffer' || op === 'buffermitredjoin' ? 'buffer'
      : op === 'buffersinglesided' ? 'single-sided-buffer'
      : 'overlay';
    const cmp = compareGeometries(resp.wkt, expectedWkt, mode, {
      distance: req.params?.distance ?? 0,
      allowMultiWrapperDiff: true,
      allowEmptyTypeDiff: true,
      allowLengthDiff: true,
    });
    if (!cmp.ok) {
      throw new Error(`XML geometry sanity check failed for ${req.id}: ${cmp.reason}`);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const source = resolve(requireOption(args, 'source'));
  const bundle = resolve(requireOption(args, 'bundle'));
  const buildDir = resolve(args.buildDir ?? join(dirname(source), '.tools', 'geos-build'));
  const controlBin = resolve(args.controlBin ?? join(dirname(source), '.tools', 'geos-control'));

  const commit = run('git', ['-C', source, 'rev-parse', 'HEAD']).stdout.trim();
  if (commit !== GEOS_PINNED_COMMIT) {
    throw new Error(`Source checkout is not at ${GEOS_PINNED_COMMIT}: ${commit}`);
  }
  const dirty = run('git', ['-C', source, 'status', '--porcelain', '--untracked-files=no']).stdout.trim();
  if (dirty) {
    throw new Error(`Pinned source checkout has tracked modifications:\n${dirty}`);
  }

  if (!args.skipBuild) {
    console.log('Building pinned GEOS 3.15.1 C++ reference with -ffp-contract=off...');
    await mkdir(dirname(buildDir), { recursive: true });
    const cmakeArgs = [
      '-S', source, '-B', buildDir,
      ...(hasCommand('ninja') ? ['-G', 'Ninja'] : []),
      '-DCMAKE_BUILD_TYPE=Release',
      '-DCMAKE_C_FLAGS=-ffp-contract=off',
      '-DCMAKE_CXX_FLAGS=-ffp-contract=off',
      '-DBUILD_TESTING=OFF',
      '-DBUILD_GEOSOP=OFF',
    ];
    run('cmake', cmakeArgs, { stdio: 'inherit' });
    run('cmake', ['--build', buildDir, '--target', 'geos', 'geos_c', '-j8'], { stdio: 'inherit' });
  }

  const cxx = process.env.CXX || (hasCommand('clang++') ? 'clang++' : 'g++');
  if (!args.skipBuild || !existsSync(controlBin)) {
    console.log('Compiling GeosControl.cpp reference harness...');
    const rpath = `-Wl,-rpath,${join(buildDir, 'lib')}`;
    run(cxx, [
      '-std=c++17', '-O2', '-ffp-contract=off', '-DUSE_UNSTABLE_GEOS_CPP_API',
      '-Wall', '-Wextra',
      `-I${join(source, 'include')}`,
      `-I${join(buildDir, 'include')}`,
      `-I${join(buildDir, 'capi')}`,
      join(here, 'GeosControl.cpp'),
      `-L${join(buildDir, 'lib')}`, rpath,
      '-lgeos_c', '-lgeos',
      '-o', controlBin,
    ], { stdio: 'inherit' });
  }

  const versionOut = run(controlBin, ['--version']).stdout.trim();
  if (versionOut !== PROTOCOL_VERSION) {
    throw new Error(`Unexpected GeosControl protocol version: ${versionOut}`);
  }

  const xmlSuites = await discoverXmlSuites(source);
  const capiSuites = buildCapiSuites();

  const stage = await mkdtemp(join(tmpdir(), 'geos-baseline-'));
  try {
    const casesDir = join(stage, 'cases');
    await mkdir(casesDir, { recursive: true });

    const manifestCases = [];
    let totalChecks = 0;
    let skippedXmlInputs = 0;

    for (const meta of SUITE_METADATA) {
      const isXml = xmlSuites.has(meta.id);
      const rawEntries = isXml ? xmlSuites.get(meta.id) : capiSuites.get(meta.id);
      const requests = isXml ? rawEntries.map(e => e.req) : rawEntries;

      const startedA = Date.now();
      const runA = runControlBatch(controlBin, requests, 1);
      const controlElapsedMs = Date.now() - startedA;
      const runB = runControlBatch(controlBin, requests, meta.threads);

      const records = [];
      for (let i = 0; i < requests.length; i += 1) {
        const respA = runA[i];
        const respB = runB[i];
        if (JSON.stringify(respA) !== JSON.stringify(respB)) {
          throw new Error(`Nondeterministic C++ control response in ${meta.id} at ${requests[i].id}`);
        }
        if (isXml) {
          const xmlExpected = rawEntries[i].xmlExpected;
          if (!respA.ok && xmlExpected.toLowerCase() !== 'exception' &&
              /ParseException/i.test(String(respA.error ?? ''))) {
            skippedXmlInputs += 1;
            continue;
          }
          verifyXmlAgreement(controlBin, requests[i], respA, xmlExpected);
        } else {
          const expectError = requests[i].id.includes(':malformed-') || requests[i].id.includes(':error-');
          if (expectError && respA.ok) {
            throw new Error(`Error/malformed input check unexpectedly succeeded: ${requests[i].id}`);
          }
          if (!expectError && !respA.ok) {
            throw new Error(`C-API check failed in C++ control: ${requests[i].id}: ${respA.error}`);
          }
          if (requests[i].op === 'strtree_scenario' && respA.ok) {
            const remainingSet = new Set(respA.value?.remaining ?? []);
            for (const hitList of respA.value?.queries ?? []) {
              for (const idx of hitList) {
                if (!remainingSet.has(idx)) {
                  throw new Error(`STRtree query returned removed index ${idx} in ${requests[i].id}`);
                }
              }
            }
            for (const idx of respA.value?.nearest ?? []) {
              if (idx !== null && !remainingSet.has(idx)) {
                throw new Error(`STRtree nearest returned removed index ${idx} in ${requests[i].id}`);
              }
            }
          }
        }
        records.push({ req: requests[i], expected: respA });
      }

      if (records.length === 0) {
        throw new Error(`Suite ${meta.id} produced zero verified checks`);
      }

      const ndjson = `${records.map(r => JSON.stringify(r)).join('\n')}\n`;
      const gz = gzipSync(Buffer.from(ndjson, 'utf8'), { level: 9 });
      const relFile = `cases/${meta.id}.ndjson.gz`;
      await writeFile(join(stage, relFile), gz);

      totalChecks += records.length;
      manifestCases.push({
        id: meta.id,
        category: meta.category,
        threads: meta.threads,
        ...(meta.timeoutMs !== undefined ? { timeoutMs: meta.timeoutMs } : {}),
        units: meta.units,
        file: relFile,
        checks: records.length,
        controlElapsedMs,
        sha256: sha256(gz),
      });
      console.log(`Captured ${meta.id}: ${records.length} checks (${(gz.length / 1024).toFixed(1)} KiB gz)`);
    }

    const manifest = {
      version: 1,
      kind: 'geos-cpp-control',
      protocol: PROTOCOL_VERSION,
      reference: {
        project: 'GEOS',
        version: GEOS_PINNED_VERSION,
        capiVersion: '1.21.2',
        jtsPort: '1.20.0',
        commit: GEOS_PINNED_COMMIT,
        compilerFlags: ['-O2', '-ffp-contract=off'],
      },
      provenance: {
        kind: 'cpp-control',
        controlRuns: 2,
        deterministic: true,
        host: {
          platform: process.platform,
          arch: process.arch,
          compiler: cxx,
        },
        totalChecks,
        skippedXmlParseCases: skippedXmlInputs,
      },
      cases: manifestCases,
      units: UNIT_MAP,
      coverage: SUITE_METADATA.map(s => ({
        category: s.category,
        caseId: s.id,
        implemented: true,
      })),
    };

    await writeFile(join(stage, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    await mkdir(dirname(bundle), { recursive: true });
    const entries = ['manifest.json', ...manifestCases.map(c => c.file)];
    run(resolveTarCommand(), ['-cf', bundle, '-C', stage, ...entries]);
    const bundleBytes = await readFile(bundle);
    console.log(`GEOS C++ control baseline written to ${bundle} (${totalChecks} checks, ${(bundleBytes.length / 1024).toFixed(1)} KiB, sha256=${sha256(bundleBytes)})`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exitCode = 2;
});
