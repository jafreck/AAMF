import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const CORE_WEEKDAY_PATHS = ['crates/weekday-core/src/weekday.rs', 'crates/weekday-cli/src/main.rs'];
const CORE_DATE_PATHS = ['crates/weekday-core/src/date.rs', 'crates/weekday-core/src/iso_week.rs', 'crates/weekday-cli/src/main.rs'];
const SCHEDULE_BIZ_PATHS = ['crates/weekday-schedule/src/business_days.rs', 'crates/weekday-cli/src/main.rs'];
const SCHEDULE_REC_PATHS = ['crates/weekday-schedule/src/recurrence.rs', 'crates/weekday-cli/src/main.rs'];
const CLI_PATHS = ['crates/weekday-cli/src/main.rs'];

const cases = [
  ...[-10000, -365, -8, -7, -1, 0, 1, 6, 7, 8, 365, 10000].map(n => ({
    id: `offset-${n}`,
    args: ['offset', String(n)],
    repairPaths: CORE_WEEKDAY_PATHS,
  })),
  ...[-8, -1, 0, 1, 2, 3, 4, 5, 6, 7, 13].flatMap(n => [
    { id: `name-${n}`, args: ['name', String(n)], repairPaths: CORE_WEEKDAY_PATHS },
    { id: `short-name-${n}`, args: ['short-name', String(n)], repairPaths: CORE_WEEKDAY_PATHS },
  ]),
  ...[
    'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday',
    'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun',
    '  tUeSdAy  ', 'sun', 'FRI',
  ].map((text, idx) => ({
    id: `parse-weekday-${idx}`,
    args: ['parse-weekday', text],
    repairPaths: CORE_WEEKDAY_PATHS,
  })),
  ...[
    '0001-01-01',
    '1600-02-29',
    '1900-02-28',
    '1900-03-01',
    '1969-12-31',
    '1970-01-01',
    '1970-01-04',
    '2000-02-29',
    '2015-12-31',
    '2019-12-30',
    '2019-12-31',
    '2020-01-01',
    '2020-12-31',
    '2021-01-01',
    '2021-01-03',
    '2021-01-04',
    '2024-02-29',
    '2026-12-31',
    '2027-01-03',
    '2100-02-28',
    '9999-12-31',
  ].map(date => ({
    id: `date-info-${date}`,
    args: ['date-info', date],
    json: true,
    repairPaths: CORE_DATE_PATHS,
  })),
  ...[-719162, -25567, -1, 0, 1, 10957, 19782, 20454, 2932896].map(days => ({
    id: `from-epoch-${days}`,
    args: ['from-epoch', String(days)],
    repairPaths: CORE_DATE_PATHS,
  })),
  { id: 'add-days-leap-forward', args: ['add-days', '2024-02-28', '2'], repairPaths: CORE_DATE_PATHS },
  { id: 'add-days-leap-backward', args: ['add-days', '2024-03-01', '-2'], repairPaths: CORE_DATE_PATHS },
  { id: 'add-days-non-leap', args: ['add-days', '1900-02-28', '1'], repairPaths: CORE_DATE_PATHS },
  { id: 'add-days-zero', args: ['add-days', '1970-01-01', '0'], repairPaths: CORE_DATE_PATHS },
  { id: 'add-days-year-boundary', args: ['add-days', '2025-12-31', '365'], repairPaths: CORE_DATE_PATHS },
  { id: 'is-working-day-weekday', args: ['is-working-day', '2025-01-02'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'is-working-day-weekend', args: ['is-working-day', '2025-01-04'], repairPaths: SCHEDULE_BIZ_PATHS },
  {
    id: 'is-working-day-holiday',
    args: ['is-working-day', '2025-01-01', '--holidays', '2025-01-01,2025-12-25'],
    repairPaths: SCHEDULE_BIZ_PATHS,
  },
  { id: 'add-biz-friday-plus-1', args: ['add-business-days', '2025-01-03', '1'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'add-biz-monday-minus-1', args: ['add-business-days', '2025-01-06', '-1'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'add-biz-zero-weekday', args: ['add-business-days', '2025-01-02', '0'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'add-biz-zero-weekend', args: ['add-business-days', '2025-01-04', '0'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'add-biz-saturday-plus-1', args: ['add-business-days', '2025-01-04', '1'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'add-biz-sunday-minus-1', args: ['add-business-days', '2025-01-05', '-1'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'add-biz-leap-multiweek', args: ['add-business-days', '2024-02-27', '15'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'add-biz-year-back', args: ['add-business-days', '2025-01-03', '-20'], repairPaths: SCHEDULE_BIZ_PATHS },
  {
    id: 'add-biz-holidays-forward',
    args: ['add-business-days', '2025-01-03', '2', '--holidays', '2025-01-06,2025-01-07,2025-01-04'],
    repairPaths: SCHEDULE_BIZ_PATHS,
  },
  {
    id: 'add-biz-holidays-backward',
    args: ['add-business-days', '2025-01-08', '-2', '--holidays', '2025-01-07,2025-01-06,2025-01-06'],
    repairPaths: SCHEDULE_BIZ_PATHS,
  },
  { id: 'biz-between-equal', args: ['business-days-between', '2025-01-06', '2025-01-06'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'biz-between-week', args: ['business-days-between', '2025-01-06', '2025-01-10'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'biz-between-reverse', args: ['business-days-between', '2025-01-10', '2025-01-06'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'biz-between-weekend-only', args: ['business-days-between', '2025-01-04', '2025-01-05'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'biz-between-sat-to-mon', args: ['business-days-between', '2025-01-04', '2025-01-06'], repairPaths: SCHEDULE_BIZ_PATHS },
  {
    id: 'biz-between-holidays',
    args: ['business-days-between', '2024-12-23', '2025-01-03', '--holidays', '2024-12-25,2024-12-26,2025-01-01,2024-12-28'],
    repairPaths: SCHEDULE_BIZ_PATHS,
  },
  {
    id: 'biz-between-holidays-reverse',
    args: ['business-days-between', '2025-01-03', '2024-12-23', '--holidays', '2024-12-25,2024-12-26,2025-01-01'],
    repairPaths: SCHEDULE_BIZ_PATHS,
  },
  { id: 'next-weekday-same-excl', args: ['next-weekday', '2025-01-06', '0'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'next-weekday-same-incl', args: ['next-weekday', '2025-01-06', '0', '--inclusive'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'next-weekday-later', args: ['next-weekday', '2025-01-06', '4'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'next-weekday-earlier-wrap', args: ['next-weekday', '2025-01-09', '1'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'next-weekday-negative-arg', args: ['next-weekday', '2024-02-28', '-1'], repairPaths: SCHEDULE_BIZ_PATHS },
  { id: 'nth-weekday-mlk', args: ['nth-weekday', '2025', '1', '0', '3'], repairPaths: SCHEDULE_REC_PATHS },
  { id: 'nth-weekday-thanksgiving', args: ['nth-weekday', '2025', '11', '3', '4'], repairPaths: SCHEDULE_REC_PATHS },
  { id: 'nth-weekday-memorial-last', args: ['nth-weekday', '2025', '5', '0', '-1'], repairPaths: SCHEDULE_REC_PATHS },
  { id: 'nth-weekday-second-last', args: ['nth-weekday', '2025', '5', '0', '-2'], repairPaths: SCHEDULE_REC_PATHS },
  { id: 'nth-weekday-fifth-friday', args: ['nth-weekday', '2025', '1', '4', '5'], repairPaths: SCHEDULE_REC_PATHS },
  { id: 'nth-weekday-leap-feb-fifth-thu', args: ['nth-weekday', '2024', '2', '3', '5'], repairPaths: SCHEDULE_REC_PATHS },
  {
    id: 'recurrence-weekly-mwf',
    args: ['recurrence', '2025-01-01', '2025-01-15', '0,2,4', '1'],
    json: true,
    repairPaths: SCHEDULE_REC_PATHS,
  },
  {
    id: 'recurrence-biweekly-midweek-anchor',
    args: ['recurrence', '2025-01-08', '2025-02-05', '4,0,4', '2', '--holidays', '2025-01-20,2025-01-24'],
    json: true,
    repairPaths: SCHEDULE_REC_PATHS,
  },
  {
    id: 'recurrence-single-day-match',
    args: ['recurrence', '2025-01-06', '2025-01-06', '0', '1'],
    json: true,
    repairPaths: SCHEDULE_REC_PATHS,
  },
  {
    id: 'recurrence-single-day-miss',
    args: ['recurrence', '2025-01-06', '2025-01-06', '1', '1'],
    json: true,
    repairPaths: SCHEDULE_REC_PATHS,
  },
  {
    id: 'recurrence-triweekly-leap',
    args: ['recurrence', '2024-02-01', '2024-03-31', '3', '3'],
    json: true,
    repairPaths: SCHEDULE_REC_PATHS,
  },
];

const errorCases = [
  { id: 'err-missing-cmd', args: [], repairPaths: CLI_PATHS },
  { id: 'err-unknown-cmd', args: ['bogus'], repairPaths: CLI_PATHS },
  { id: 'err-offset-non-int', args: ['offset', '3.5'], repairPaths: CLI_PATHS },
  { id: 'err-parse-weekday-invalid', args: ['parse-weekday', 'Funday'], repairPaths: CORE_WEEKDAY_PATHS },
  { id: 'err-parse-weekday-empty', args: ['parse-weekday', ''], repairPaths: CORE_WEEKDAY_PATHS },
  { id: 'err-date-non-leap-feb29', args: ['date-info', '2023-02-29'], repairPaths: CORE_DATE_PATHS },
  { id: 'err-date-1900-feb29', args: ['date-info', '1900-02-29'], repairPaths: CORE_DATE_PATHS },
  { id: 'err-date-month-13', args: ['date-info', '2024-13-01'], repairPaths: CORE_DATE_PATHS },
  { id: 'err-date-april-31', args: ['date-info', '2024-04-31'], repairPaths: CORE_DATE_PATHS },
  { id: 'err-date-unpadded', args: ['date-info', '2024-1-1'], repairPaths: CORE_DATE_PATHS },
  { id: 'err-date-year-zero', args: ['date-info', '0000-01-01'], repairPaths: CORE_DATE_PATHS },
  { id: 'err-nth-zero', args: ['nth-weekday', '2025', '1', '0', '0'], repairPaths: SCHEDULE_REC_PATHS },
  { id: 'err-nth-missing-5th', args: ['nth-weekday', '2025', '2', '0', '5'], repairPaths: SCHEDULE_REC_PATHS },
  { id: 'err-nth-missing-neg5th', args: ['nth-weekday', '2025', '2', '0', '-5'], repairPaths: SCHEDULE_REC_PATHS },
  { id: 'err-recurrence-reversed', args: ['recurrence', '2025-01-10', '2025-01-01', '0', '1'], repairPaths: SCHEDULE_REC_PATHS },
  { id: 'err-recurrence-zero-interval', args: ['recurrence', '2025-01-01', '2025-01-10', '0', '0'], repairPaths: SCHEDULE_REC_PATHS },
  { id: 'err-recurrence-empty-days', args: ['recurrence', '2025-01-01', '2025-01-10', '', '1'], repairPaths: SCHEDULE_REC_PATHS },
];

function ensureBinary(binaryPath, targetDir) {
  if (existsSync(binaryPath)) return;
  const built = spawnSync('cargo', ['build', '--quiet', '--workspace'], {
    cwd: targetDir,
    encoding: 'utf8',
  });
  if (built.error) throw built.error;
  if (built.status !== 0) {
    throw new Error(`cargo build failed (exit ${built.status}): ${(built.stderr || built.stdout || '').trim()}`);
  }
  if (!existsSync(binaryPath)) {
    throw new Error(`Expected built weekday binary at ${binaryPath}`);
  }
}

function invokeTarget(binaryPath, targetDir, args) {
  const result = spawnSync(binaryPath, args, { cwd: targetDir, encoding: 'utf8' });
  if (result.error) throw result.error;
  return {
    exitCode: result.status ?? -1,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  };
}

try {
  const mode = process.argv[2];
  if (mode !== 'verify') {
    throw new Error('Expected verify [target-directory]');
  }
  const { runCli } = await import('./weekday.ts');
  const targetDir = resolve(process.argv[3] ?? process.cwd());
  const cargoTargetDir = process.env.CARGO_TARGET_DIR
    ? resolve(targetDir, process.env.CARGO_TARGET_DIR)
    : join(targetDir, 'target');
  const binaryName = process.platform === 'win32' ? 'weekday.exe' : 'weekday';
  const binaryPath = join(cargoTargetDir, 'debug', binaryName);
  ensureBinary(binaryPath, targetDir);

  const findings = [];

  for (const testCase of cases) {
    const expectedRaw = runCli(testCase.args);
    const actual = invokeTarget(binaryPath, targetDir, testCase.args);
    if (actual.exitCode !== 0) {
      findings.push({
        id: testCase.id,
        severity: 'major',
        category: 'behavior',
        message: `Command [${testCase.args.join(' ')}] exited ${actual.exitCode} (expected 0): ${actual.stderr || actual.stdout}`,
        repairPaths: testCase.repairPaths,
      });
      continue;
    }
    if (testCase.json) {
      let actualParsed;
      try {
        actualParsed = JSON.parse(actual.stdout);
      } catch {
        findings.push({
          id: testCase.id,
          severity: 'major',
          category: 'behavior',
          message: `Command [${testCase.args.join(' ')}] returned invalid JSON: ${JSON.stringify(actual.stdout)}`,
          repairPaths: testCase.repairPaths,
        });
        continue;
      }
      const expectedParsed = JSON.parse(expectedRaw);
      if (!isDeepStrictEqual(actualParsed, expectedParsed)) {
        findings.push({
          id: testCase.id,
          severity: 'major',
          category: 'behavior',
          message: `Command [${testCase.args.join(' ')}] mismatch: expected ${expectedRaw}, got ${actual.stdout}`,
          repairPaths: testCase.repairPaths,
        });
      }
    } else if (actual.stdout !== expectedRaw) {
      findings.push({
        id: testCase.id,
        severity: 'major',
        category: 'behavior',
        message: `Command [${testCase.args.join(' ')}] mismatch: expected ${JSON.stringify(expectedRaw)}, got ${JSON.stringify(actual.stdout)}`,
        repairPaths: testCase.repairPaths,
      });
    }
  }

  for (const errCase of errorCases) {
    let sourceThrew = false;
    try {
      runCli(errCase.args);
    } catch {
      sourceThrew = true;
    }
    if (!sourceThrew) {
      throw new Error(`Oracle error case ${errCase.id} did not throw in reference source`);
    }
    const actual = invokeTarget(binaryPath, targetDir, errCase.args);
    if (actual.exitCode === 0) {
      findings.push({
        id: errCase.id,
        severity: 'major',
        category: 'error-handling',
        message: `Command [${errCase.args.join(' ')}] exited 0 on invalid input (expected non-zero), stdout=${JSON.stringify(actual.stdout)}`,
        repairPaths: errCase.repairPaths,
      });
    }
  }

  if (findings.length > 0) {
    console.log('AAMF_ORACLE_FINDINGS_V1 ' + JSON.stringify({ findings }));
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
