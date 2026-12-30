import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MismatchError, SetupError } from '../errors.ts';
import type { Scenario, ScenarioContext, ScenarioResult } from '../types.ts';
import { asUtf8, fileExists, sha256 } from '../util.ts';
import { withCandidateServer } from './helpers.ts';

const C_ABI_SQL_PATTERN =
  /\bLANGUAGE\s+C\b|:'regresslib'|\/regress\b|\bautoinc\b|\brefint\b|\bbinary_coercible\s*\(|\bexpanded_record_(?:identity|info|field_text)\b|\bwidget_(?:in|out)\b|\bCREATE\s+TYPE\s+widget\b|\boverpaid\s*\(|\bcity_budget\b|\binjection_points?\b/i;

const TAP_INCOMPATIBLE_PATTERN =
  /\b(?:test_decoding|injection_points?|pg_prewarm|amcheck|test_rls_hooks|test_shm_mq|test_slru|test_oat_hooks|pg_rewind|pg_verifybackup|pg_combinebackup|pg_createsubscriber|pg_upgrade|pg_archivecleanup|pg_config|top_builddir|Makefile\.global|sslfiles|LANGUAGE\s+C)\b/i;

const TAP_SUITE_DIRS: readonly string[] = [
  'src/bin/initdb/t',
  'src/bin/pg_ctl/t',
  'src/bin/pg_controldata/t',
  'src/bin/pg_resetwal/t',
  'src/bin/pg_checksums/t',
  'src/bin/pg_waldump/t',
  'src/test/authentication/t',
  'src/test/recovery/t',
  'src/test/subscription/t',
];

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

export function usesCSharedLibrary(content: string): boolean {
  return C_ABI_SQL_PATTERN.test(content);
}

export function stripRegressLibFromTestSetup(content: string): string {
  const lines = content.split('\n');
  const out: string[] = [];
  let skipping = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!skipping && /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\b/i.test(line)) {
      let end = i;
      let block = line;
      while (end + 1 < lines.length && !lines[end].includes(';')) {
        end += 1;
        block += `\n${lines[end]}`;
      }
      if (/:'regresslib'/i.test(block) && /\bLANGUAGE\s+C\b/i.test(block)) {
        skipping = true;
        if (line.includes(';')) skipping = false;
        continue;
      }
    }
    if (skipping) {
      if (line.includes(';')) skipping = false;
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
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

export async function discoverCAbiExclusions(
  inputDir: string,
  rawSchedule: string,
  kind: 'regress' | 'isolation',
): Promise<Set<string>> {
  const exclusions = new Set<string>();
  const subDir = kind === 'regress' ? 'sql' : 'specs';
  const ext = kind === 'regress' ? '.sql' : '.spec';
  for (const name of collectScheduleTestNames(rawSchedule)) {
    if (kind === 'regress' && name === 'test_setup') continue;
    const filePath = join(inputDir, subDir, `${name}${ext}`);
    if (!(await fileExists(filePath))) continue;
    const content = await readFile(filePath, 'utf8');
    if (usesCSharedLibrary(content)) exclusions.add(name);
  }
  return exclusions;
}

async function stagePureTestSetup(inputDir: string, outDir: string): Promise<boolean> {
  const sqlSrc = join(inputDir, 'sql', 'test_setup.sql');
  const expSrc = join(inputDir, 'expected', 'test_setup.out');
  if (!(await fileExists(sqlSrc)) || !(await fileExists(expSrc))) return false;
  const sqlContent = stripRegressLibFromTestSetup(await readFile(sqlSrc, 'utf8'));
  const expContent = stripRegressLibFromTestSetup(await readFile(expSrc, 'utf8'));
  await Promise.all([
    mkdir(join(outDir, 'sql'), { recursive: true }),
    mkdir(join(outDir, 'expected'), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(outDir, 'sql', 'test_setup.sql'), sqlContent, 'utf8'),
    writeFile(join(outDir, 'expected', 'test_setup.out'), expContent, 'utf8'),
  ]);
  return true;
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
  const exclusions = await discoverCAbiExclusions(inputDir, rawSchedule, kind);
  const filtered = filterScheduleContent(rawSchedule, exclusions);
  if (filtered.testCount === 0) {
    throw new SetupError(`Filtered schedule ${schedulePath} produced zero tests`);
  }
  const outDir = join(ctx.workDir, `${caseId}-out`);
  await mkdir(join(outDir, 'testtablespace'), { recursive: true });
  const stagedSetup = kind === 'regress' ? await stagePureTestSetup(inputDir, outDir) : false;
  const filteredSchedulePath = join(outDir, `filtered_${scheduleName}`);
  await writeFile(filteredSchedulePath, filtered.content, 'utf8');

  return withCandidateServer(
    ctx,
    caseId,
    async server => {
      const ep = server.endpoint();
      const refBinDir = dirname(ctx.reference.psql);
      const args = [
        '--use-existing',
        `--bindir=${refBinDir}`,
        `--host=${ep.host}`,
        `--port=${ep.port}`,
        '--user=postgres',
        '--dbname=regression',
        `--inputdir=${inputDir}`,
        `--outputdir=${outDir}`,
        ...(stagedSetup ? [`--expecteddir=${outDir}`] : []),
        `--schedule=${filteredSchedulePath}`,
      ];
      const result = ctx.exec(runner, args, {
        env: {
          ...process.env,
          PATH: `${refBinDir}:${process.env.PATH ?? ''}`,
          PG_ABS_SRCDIR: inputDir,
          PG_ABS_BUILDDIR: outDir,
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
        detail: `${toolName} schedule passed (${filtered.testCount} tests, ${exclusions.size} C-ABI excluded)`,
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
    description: 'PostgreSQL 19.0 reference pg_regress parallel_schedule executed against candidate server',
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
    id: 'ref-tap-suites',
    category: 'reference-pg-suites',
    unit: 'tap',
    description: 'PostgreSQL 19.0 Perl TAP suites (initdb, pg_ctl, pg_controldata, pg_resetwal, pg_checksums, pg_waldump, authentication, recovery, subscription) filtered for C-ABI/out-of-scope exclusions',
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
        detail: `${tapResults.length} PostgreSQL 19.0 TAP suites passed (${totalIncluded} tests, ${totalExcluded} C-ABI/out-of-scope excluded)`,
        digest: sha256(tapResults.join('\n')),
      };
    },
  },
]);
