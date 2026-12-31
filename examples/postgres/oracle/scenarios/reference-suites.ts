import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MismatchError, SetupError } from '../errors.ts';
import { canonicalizeOutcome } from '../pgwire.ts';
import type { Scenario, ScenarioContext, ScenarioResult } from '../types.ts';
import { asUtf8, fileExists, sha256 } from '../util.ts';
import { assertDiffQuery, withCandidateServer, withPairedServers } from './helpers.ts';

const INJECTION_POINTS_PATTERN = /\binjection_points?\b/i;

const TAP_INCOMPATIBLE_PATTERN =
  /\b(?:injection_points?|top_builddir|Makefile\.global|sslfiles)\b/i;

const TAP_SUITE_DIRS: readonly string[] = [
  'src/bin/initdb/t',
  'src/bin/pg_ctl/t',
  'src/bin/pg_controldata/t',
  'src/bin/pg_resetwal/t',
  'src/bin/pg_checksums/t',
  'src/bin/pg_waldump/t',
  'src/bin/pg_walsummary/t',
  'src/bin/psql/t',
  'src/bin/pg_dump/t',
  'src/bin/pg_basebackup/t',
  'src/bin/pg_rewind/t',
  'src/bin/pg_upgrade/t',
  'src/bin/pg_verifybackup/t',
  'src/bin/pg_combinebackup/t',
  'src/bin/pg_createsubscriber/t',
  'src/bin/pg_amcheck/t',
  'src/bin/pg_archivecleanup/t',
  'src/bin/pgbench/t',
  'src/bin/scripts/t',
  'src/test/authentication/t',
  'src/test/recovery/t',
  'src/test/subscription/t',
];

export function usesInjectionPoints(content: string): boolean {
  return INJECTION_POINTS_PATTERN.test(content);
}

export function isIncompatibleTapTest(content: string): boolean {
  return TAP_INCOMPATIBLE_PATTERN.test(content);
}

export async function discoverCompatibleTapTests(suiteDir: string): Promise<{ included: string[]; excluded: string[] }> {
  const entries = (await readdir(suiteDir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith('.pl'))
    .map(entry => entry.name)
    .sort();
  const included: string[] = [];
  const excluded: string[] = [];
  for (const name of entries) {
    const full = join(suiteDir, name);
    const content = await readFile(full, 'utf8');
    if (isIncompatibleTapTest(content)) excluded.push(name);
    else included.push(full);
  }
  return { included, excluded };
}

function requireSourceDir(ctx: ScenarioContext): string {
  if (!ctx.sourceDir) {
    throw new SetupError('PostgreSQL 19.0 source tree (--source / RAA_SOURCE_PATH) is required for reference suites');
  }
  return ctx.sourceDir;
}

export function filterScheduleContent(
  raw: string,
  exclusions: ReadonlySet<string>,
): { content: string; testCount: number } {
  const outLines: string[] = [];
  let testCount = 0;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      outLines.push(line);
      continue;
    }
    if (trimmed.startsWith('test:')) {
      const names = trimmed
        .slice('test:'.length)
        .trim()
        .split(/\s+/)
        .filter(name => name.length > 0 && !exclusions.has(name));
      if (names.length > 0) {
        testCount += names.length;
        outLines.push(`test: ${names.join(' ')}`);
      }
      continue;
    }
    if (trimmed.startsWith('ignore:')) continue;
    outLines.push(line);
  }
  return { content: `${outLines.join('\n')}\n`, testCount };
}

function collectScheduleTestNames(raw: string): string[] {
  const names: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('test:')) continue;
    for (const name of trimmed.slice('test:'.length).trim().split(/\s+/)) {
      if (name) names.push(name);
    }
  }
  return names;
}

export async function discoverInjectionPointExclusions(
  inputDir: string,
  rawSchedule: string,
  kind: 'regress' | 'isolation',
): Promise<Set<string>> {
  const exclusions = new Set<string>();
  const subDir = kind === 'regress' ? 'sql' : 'specs';
  const ext = kind === 'regress' ? '.sql' : '.spec';
  for (const name of collectScheduleTestNames(rawSchedule)) {
    const filePath = join(inputDir, subDir, `${name}${ext}`);
    if (!(await fileExists(filePath))) continue;
    const content = await readFile(filePath, 'utf8');
    if (usesInjectionPoints(content)) exclusions.add(name);
  }
  return exclusions;
}

function extractPassedTestsDigest(stdout: string): string {
  const names = stdout
    .split('\n')
    .map(line => {
      const match = /^ok\s+\d+\s+-\s+([^\s]+)\s+/.exec(line.trim());
      return match ? match[1] : null;
    })
    .filter((name): name is string => name !== null);
  return sha256(names.join('\n'));
}

async function runRegressRunner(
  caseId: string,
  toolName: 'pg_regress' | 'pg_isolation_regress',
  subDir: string,
  scheduleName: string,
  kind: 'regress' | 'isolation',
  extraServerArgs: readonly string[],
  ctx: ScenarioContext,
): Promise<ScenarioResult> {
  const sourceDir = requireSourceDir(ctx);
  const runner = ctx.reference[toolName];
  const inputDir = join(sourceDir, subDir);
  const schedulePath = join(inputDir, scheduleName);
  if (!(await fileExists(schedulePath))) {
    throw new SetupError(`Missing PostgreSQL 19.0 schedule file at ${schedulePath}`);
  }
  const rawSchedule = await readFile(schedulePath, 'utf8');
  const exclusions = await discoverInjectionPointExclusions(inputDir, rawSchedule, kind);
  const filtered = filterScheduleContent(rawSchedule, exclusions);
  if (filtered.testCount === 0) {
    throw new SetupError(`Filtered schedule ${schedulePath} produced zero tests`);
  }
  const outDir = join(ctx.workDir, `${caseId}-out`);
  await mkdir(join(outDir, 'testtablespace'), { recursive: true });
  const filteredSchedulePath = join(outDir, `filtered_${scheduleName}`);
  await writeFile(filteredSchedulePath, filtered.content, 'utf8');

  return withCandidateServer(
    ctx,
    caseId,
    async server => {
      const ep = server.endpoint();
      const refBinDir = dirname(ctx.reference.psql);
      const refInstallDir = dirname(refBinDir);
      const regressLibDir = join(refInstallDir, 'lib', 'pgregress');
      const hasDlPath = await fileExists(regressLibDir);
      const dlSuffix = process.platform === 'darwin' ? '.dylib' : '.so';
      const args = [
        '--use-existing',
        `--bindir=${refBinDir}`,
        `--host=${ep.host}`,
        `--port=${ep.port}`,
        '--user=postgres',
        '--dbname=regression',
        `--inputdir=${inputDir}`,
        `--outputdir=${outDir}`,
        ...(hasDlPath ? [`--dlpath=${regressLibDir}`] : []),
        `--schedule=${filteredSchedulePath}`,
      ];
      const result = ctx.exec(runner, args, {
        env: {
          ...process.env,
          PATH: `${refBinDir}:${process.env.PATH ?? ''}`,
          PG_ABS_SRCDIR: inputDir,
          PG_ABS_BUILDDIR: outDir,
          ...(hasDlPath ? { PG_LIBDIR: regressLibDir, PG_DLSUFFIX: dlSuffix } : {}),
        },
        timeoutMs: ctx.suiteTimeoutMs,
      });
      const stdout = asUtf8(result.stdout);
      if (result.status !== 0) {
        let diffSnippet = '';
        const diffFile = join(outDir, 'regression.diffs');
        if (await fileExists(diffFile)) {
          diffSnippet = (await readFile(diffFile, 'utf8')).slice(0, 4000);
        }
        throw new MismatchError(
          `${toolName} reported failures (exit ${result.status}):\n${stdout.trim()}\n${asUtf8(result.stderr).trim()}\n${diffSnippet}`.trim(),
          { caseId, phaseId: toolName },
        );
      }
      return {
        detail: `${toolName} schedule passed (${filtered.testCount} tests, incl. C extensions; ${exclusions.size} injection_points excluded)`,
        digest: extractPassedTestsDigest(stdout),
      };
    },
    { extraArgs: extraServerArgs },
  );
}

async function parsePlpgsqlTests(plpgsqlDir: string): Promise<string[]> {
  const makefilePath = join(plpgsqlDir, 'Makefile');
  if (!(await fileExists(makefilePath))) {
    throw new SetupError(`Missing PL/pgSQL Makefile at ${makefilePath}`);
  }
  const content = await readFile(makefilePath, 'utf8');
  const joined = content.replace(/\\\n/g, ' ');
  const match = /REGRESS\s*=\s*([^\n]+)/.exec(joined);
  if (!match) {
    throw new SetupError(`Could not extract REGRESS test list from ${makefilePath}`);
  }
  return match[1].trim().split(/\s+/).filter(Boolean);
}

export const REFERENCE_SUITE_SCENARIOS: readonly Scenario[] = Object.freeze<Scenario[]>([
  {
    id: 'ref-pg-regress',
    category: 'reference-pg-suites',
    unit: 'regress',
    description: 'Full PostgreSQL 19.0 reference pg_regress parallel_schedule (including LANGUAGE C regress.so tests) against candidate server',
    async run(ctx) {
      return runRegressRunner(
        'ref-pg-regress',
        'pg_regress',
        'src/test/regress',
        'parallel_schedule',
        'regress',
        [],
        ctx,
      );
    },
  },
  {
    id: 'ref-isolationtester',
    category: 'reference-pg-suites',
    unit: 'isolation',
    description: 'PostgreSQL 19.0 reference pg_isolation_regress isolation_schedule executed against candidate server',
    async run(ctx) {
      return runRegressRunner(
        'ref-isolationtester',
        'pg_isolation_regress',
        'src/test/isolation',
        'isolation_schedule',
        'isolation',
        ['-c', 'max_prepared_transactions=100'],
        ctx,
      );
    },
  },
  {
    id: 'ref-plpgsql-regress',
    category: 'reference-pg-suites',
    unit: 'plpgsql',
    description: 'PostgreSQL 19.0 PL/pgSQL regression suite executed via pg_regress against candidate server',
    async run(ctx) {
      const sourceDir = requireSourceDir(ctx);
      const plpgsqlDir = join(sourceDir, 'src', 'pl', 'plpgsql', 'src');
      const tests = await parsePlpgsqlTests(plpgsqlDir);
      const outDir = join(ctx.workDir, 'ref-plpgsql-out');
      await mkdir(outDir, { recursive: true });
      return withCandidateServer(ctx, 'ref-plpgsql', async server => {
        const ep = server.endpoint();
        const refBinDir = dirname(ctx.reference.psql);
        const result = ctx.exec(
          ctx.reference.pg_regress,
          [
            '--use-existing',
            `--bindir=${refBinDir}`,
            `--host=${ep.host}`,
            `--port=${ep.port}`,
            '--user=postgres',
            '--dbname=pl_regression',
            `--inputdir=${plpgsqlDir}`,
            `--outputdir=${outDir}`,
            ...tests,
          ],
          {
            env: { ...process.env, PATH: `${refBinDir}:${process.env.PATH ?? ''}` },
            timeoutMs: ctx.suiteTimeoutMs,
          },
        );
        const stdout = asUtf8(result.stdout);
        if (result.status !== 0) {
          let diffSnippet = '';
          const diffFile = join(outDir, 'regression.diffs');
          if (await fileExists(diffFile)) {
            diffSnippet = (await readFile(diffFile, 'utf8')).slice(0, 4000);
          }
          throw new MismatchError(
            `PL/pgSQL pg_regress failed (exit ${result.status}):\n${stdout.trim()}\n${asUtf8(result.stderr).trim()}\n${diffSnippet}`.trim(),
            { caseId: 'ref-plpgsql-regress', phaseId: 'plpgsql' },
          );
        }
        return {
          detail: `PL/pgSQL pg_regress passed (${tests.length} tests)`,
          digest: extractPassedTestsDigest(stdout),
        };
      });
    },
  },
  {
    id: 'ref-contrib-and-c-ext',
    category: 'reference-pg-suites',
    unit: 'contrib',
    description: 'Differential parity for built-in contrib extensions (incl. sslinfo), PL/Perl, PL/Python, & PL/Tcl (when enabled), dynamic LANGUAGE C .so loading, encoding conversions, and JIT',
    async run(ctx) {
      const caseId = 'ref-contrib-and-c-ext';
      const refBinDir = dirname(ctx.reference.psql);
      const refInstallDir = dirname(refBinDir);
      const shlibSuffix = process.platform === 'darwin' ? '.dylib' : '.so';
      const regressSo = join(refInstallDir, 'lib', 'pgregress', `regress${shlibSuffix}`);
      const hasRegressSo = await fileExists(regressSo);
      return withPairedServers(
        ctx,
        'contrib',
        async (refServer, candServer) => {
          const [rc, cc] = await Promise.all([refServer.openClient(), candServer.openClient()]);
          const trace: string[] = [];
          try {
            const checks: ReadonlyArray<readonly [string, string]> = [
              ['ext-pg-stat-statements', 'CREATE EXTENSION pg_stat_statements; SELECT count(*) >= 0 AS ok FROM pg_stat_statements'],
              ['ext-pg-trgm', "CREATE EXTENSION pg_trgm; SELECT similarity('postgresql', 'postgres') > 0.5 AS similar"],
              ['ext-pgcrypto', "CREATE EXTENSION pgcrypto; SELECT encode(digest('pg19', 'sha256'), 'hex') AS h"],
              ['ext-citext', "CREATE EXTENSION citext; SELECT 'PostGreSQL'::citext = 'postgresql'::citext AS eq"],
              ['ext-hstore', "CREATE EXTENSION hstore; SELECT ('a=>1, b=>2'::hstore) -> 'b' AS v"],
              ['ext-btree-gin-gist', 'CREATE EXTENSION btree_gin; CREATE EXTENSION btree_gist; CREATE TEMP TABLE ext_idx (k INT, t TEXT); CREATE INDEX ON ext_idx USING gin (k, t); CREATE INDEX ON ext_idx USING gist (k, t)'],
              ['ext-uuid-ossp', "CREATE EXTENSION \"uuid-ossp\"; SELECT length(uuid_generate_v5(uuid_ns_dns(), 'postgresql.org')::text) AS ulen"],
              ['ext-ltree', "CREATE EXTENSION ltree; SELECT 'Top.Science.DB'::ltree <@ 'Top.Science'::ltree AS matched"],
              ['ext-unaccent', "CREATE EXTENSION unaccent; SELECT unaccent('Hôtel') AS plain"],
              ['ext-sslinfo', 'CREATE EXTENSION sslinfo; SELECT ssl_is_used() AS used, ssl_client_cert_present() AS cert_present'],
              ['ext-amcheck-buffercache', 'CREATE EXTENSION amcheck; CREATE EXTENSION pg_buffercache; SELECT count(*) > 0 AS has_buffers FROM pg_buffercache'],
              ['encoding-conversion', "SELECT convert_from(E'\\\\xe9'::bytea, 'LATIN1') AS utf8_char, encode(convert(convert_to('é', 'UTF8'), 'UTF8', 'LATIN1'), 'hex') AS latin1_hex"],
              ['jit-execution', 'SET jit = on; SET jit_above_cost = 0; SELECT sum(g * 2)::bigint AS total FROM generate_series(1, 5000) AS g'],
            ];
            for (const [phaseId, sql] of checks) {
              const out = await assertDiffQuery(rc, cc, sql, caseId, phaseId);
              trace.push(`${phaseId}:${JSON.stringify(canonicalizeOutcome(out, { ordered: true }))}`);
            }
            const availRes = await rc.query("SELECT name FROM pg_available_extensions WHERE name IN ('plperl', 'plpython3u', 'pltcl')");
            const availPl = new Set((availRes.results[0]?.rows ?? []).map(r => r[0]));
            if (availPl.has('plperl')) {
              const plperlOut = await assertDiffQuery(
                rc,
                cc,
                "CREATE EXTENSION plperl; CREATE EXTENSION jsonb_plperl; CREATE FUNCTION raa_plperl_add(a int, b int) RETURNS int LANGUAGE plperl AS $$ return $_[0] + $_[1]; $$; SELECT raa_plperl_add(19, 23) AS sum",
                caseId,
                'plperl-parity',
              );
              trace.push(`plperl:${JSON.stringify(canonicalizeOutcome(plperlOut, { ordered: true }))}`);
            }
            if (availPl.has('plpython3u')) {
              const plpyOut = await assertDiffQuery(
                rc,
                cc,
                "CREATE EXTENSION plpython3u; CREATE EXTENSION jsonb_plpython3u; CREATE FUNCTION raa_plpy_mul(a int, b int) RETURNS int LANGUAGE plpython3u AS $$ return a * b $$; SELECT raa_plpy_mul(6, 7) AS prod",
                caseId,
                'plpython3u-parity',
              );
              trace.push(`plpython3u:${JSON.stringify(canonicalizeOutcome(plpyOut, { ordered: true }))}`);
            }
            if (availPl.has('pltcl')) {
              const pltclOut = await assertDiffQuery(
                rc,
                cc,
                'CREATE EXTENSION pltcl; CREATE FUNCTION raa_pltcl_add(a int, b int) RETURNS int LANGUAGE pltcl AS $$ return [expr {$1 + $2}] $$; SELECT raa_pltcl_add(11, 31) AS sum',
                caseId,
                'pltcl-parity',
              );
              trace.push(`pltcl:${JSON.stringify(canonicalizeOutcome(pltclOut, { ordered: true }))}`);
            }
            if (hasRegressSo) {
              const escapedPath = regressSo.replaceAll("'", "''");
              const cExtOut = await assertDiffQuery(
                rc,
                cc,
                `CREATE FUNCTION raa_c_coercible(oid, oid) RETURNS bool AS '${escapedPath}', 'binary_coercible' LANGUAGE C STRICT; SELECT raa_c_coercible('int4'::regtype, 'int4'::regtype) AS same_type`,
                caseId,
                'dynamic-c-extension-abi',
              );
              trace.push(`c-abi:${JSON.stringify(canonicalizeOutcome(cExtOut, { ordered: true }))}`);
            }
            return {
              detail: `differential contrib extensions (incl. sslinfo), encoding conversion, JIT${availPl.has('plperl') ? ', PL/Perl' : ''}${availPl.has('plpython3u') ? ', PL/Python' : ''}${availPl.has('pltcl') ? ', PL/Tcl' : ''}${hasRegressSo ? ', and dynamic LANGUAGE C .so ABI' : ''} matched`,
              digest: sha256(trace.join('\n')),
            };
          } finally {
            rc.close();
            cc.close();
          }
        },
        { extraArgs: ['-c', 'shared_preload_libraries=pg_stat_statements'] },
      );
    },
  },
  {
    id: 'ref-tap-suites',
    category: 'reference-pg-suites',
    unit: 'tap',
    description: 'PostgreSQL 19.0 Perl TAP suites across all core binaries, authentication, recovery, and subscription',
    async run(ctx) {
      const sourceDir = requireSourceDir(ctx);
      const perlCheck = ctx.exec('perl', ['-MIPC::Run', '-e', '1'], { isSetup: true, timeoutMs: 10_000 });
      if (perlCheck.status !== 0) {
        throw new SetupError(`Perl IPC::Run is required for PostgreSQL TAP suites: ${asUtf8(perlCheck.stderr)}`);
      }
      const existingDirs: string[] = [];
      for (const rel of TAP_SUITE_DIRS) {
        const full = join(sourceDir, rel);
        if (await fileExists(full)) existingDirs.push(rel);
      }
      if (existingDirs.length === 0) {
        throw new SetupError(`No PostgreSQL TAP test directories found under ${sourceDir}`);
      }
      const candBinDir = dirname(ctx.candidate.postgres);
      const refBinDir = dirname(ctx.reference.psql);
      const perlLibDir = join(sourceDir, 'src', 'test', 'perl');
      const tapResults: string[] = [];
      let totalIncluded = 0;
      let totalExcluded = 0;
      for (const rel of existingDirs) {
        const suiteDir = join(sourceDir, rel);
        const { included, excluded } = await discoverCompatibleTapTests(suiteDir);
        totalExcluded += excluded.length;
        if (included.length === 0) continue;
        totalIncluded += included.length;
        const testOutDir = join(ctx.workDir, 'tap', rel.replace(/\//g, '_'));
        const testLogDir = join(testOutDir, 'log');
        const testDataDir = join(testOutDir, 'data');
        await Promise.all([
          mkdir(testLogDir, { recursive: true }),
          mkdir(testDataDir, { recursive: true }),
        ]);
        const proveRes = ctx.exec('prove', ['-I', perlLibDir, '-I', suiteDir, ...included], {
          cwd: testOutDir,
          env: {
            ...process.env,
            PATH: `${candBinDir}:${refBinDir}:${process.env.PATH ?? ''}`,
            PG_REGRESS: ctx.reference.pg_regress,
            PG_TEST_EXTRA: '',
            TESTLOGDIR: testLogDir,
            TESTDATADIR: testDataDir,
            top_srcdir: sourceDir,
          },
          timeoutMs: ctx.suiteTimeoutMs,
        });
        if (proveRes.status !== 0) {
          throw new MismatchError(
            `PostgreSQL TAP suite ${rel} failed (exit ${proveRes.status}):\n${asUtf8(proveRes.stdout).slice(-3000)}\n${asUtf8(proveRes.stderr).slice(-2000)}`.trim(),
            { caseId: 'ref-tap-suites', phaseId: rel },
          );
        }
        tapResults.push(`${rel}:${included.length}ok`);
      }
      if (totalIncluded === 0) {
        throw new SetupError(`Filtered TAP suites under ${sourceDir} produced zero runnable tests`);
      }
      return {
        detail: `${tapResults.length} PostgreSQL 19.0 TAP suites passed (${totalIncluded} tests, ${totalExcluded} excluded)`,
        digest: sha256(tapResults.join('\n')),
      };
    },
  },
]);
