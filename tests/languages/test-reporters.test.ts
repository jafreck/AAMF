import { describe, expect, it } from 'vitest';
import {
  cargoTestOutput, dotnetTestOutput, goTestOutput, jestOutput, pytestOutput, vitestOutput,
} from '../../src/languages/test-reporters.js';
import { cargoTestReport } from '../helpers/test-reports.js';

const mixed = { testsDiscovered: 3, testsPassed: 1, testsFailed: 1, testsSkipped: 1 };
const goEvents = [
  { Action: 'start' },
  { Action: 'run', Test: 'TestPass' }, { Action: 'pass', Test: 'TestPass' },
  { Action: 'run', Test: 'TestFail' }, { Action: 'fail', Test: 'TestFail' },
  { Action: 'run', Test: 'TestSkip' }, { Action: 'skip', Test: 'TestSkip' },
  { Action: 'fail' },
];
const goLog = (events: readonly object[]) => events.map(event => JSON.stringify({ Package: 'example', ...event })).join('\n');
const goReport = goLog(goEvents);

const jsReport = JSON.stringify({
  success: false, numTotalTests: 3, numPassedTests: 1, numFailedTests: 1, numPendingTests: 0, numTodoTests: 1,
  testResults: [{
    name: 'example.test.js',
    assertionResults: [
      { fullName: 'passing test', status: 'passed' },
      { fullName: 'failing test', status: 'failed' },
      { fullName: 'planned test', status: 'todo' },
    ],
  }],
});

const junit = `<testsuites><testsuite tests="3" failures="1" errors="0" skipped="1">
  <testcase name="passes"/><testcase name="fails"><failure/></testcase><testcase name="skipped"><skipped/></testcase>
</testsuite></testsuites>`;

const trx = `<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">
  <Results>
    <UnitTestResult executionId="a" testName="passes" outcome="Passed"/>
    <UnitTestResult executionId="b" testName="fails" outcome="Failed"/>
    <UnitTestResult executionId="c" testName="not run" outcome="NotExecuted"/>
  </Results>
  <ResultSummary outcome="Failed"><Counters total="3" passed="1" failed="1" notExecuted="1"/></ResultSummary>
</TestRun>`;

describe('reporter evidence', () => {
  it('only credits Cargo tests from a complete, internally consistent suite', () => {
    const report = cargoTestReport(2);
    expect(cargoTestOutput.parseReport!([report], 'fixture')).toMatchObject({
      testsDiscovered: 2, testsPassed: 2, testsFailed: 0, testsSkipped: 0,
    });
    expect(cargoTestOutput.parseReport!([report.trimEnd().split('\n').slice(0, -1).join('\n')], 'fixture')).toBeUndefined();
  });

  it('distinguishes actual Cargo failures from ignored tests, benchmarks, and timeout annotations', () => {
    const report = [
      { type: 'suite', event: 'started', test_count: 4 },
      { type: 'test', event: 'started', name: 'works' },
      { type: 'test', event: 'timeout', name: 'works' },
      { type: 'test', event: 'ok', name: 'works' },
      { type: 'test', event: 'started', name: 'breaks' },
      { type: 'test', event: 'failed', name: 'breaks' },
      { type: 'test', event: 'started', name: 'ignored' },
      { type: 'test', event: 'ignored', name: 'ignored' },
      { type: 'test', event: 'started', name: 'measures' },
      { type: 'bench', name: 'measures', median: 10, deviation: 1 },
      { type: 'suite', event: 'failed', passed: 1, failed: 1, ignored: 1, measured: 1 },
    ].map(row => JSON.stringify(row)).join('\n');
    expect(cargoTestOutput.parseReport!([report], 'fixture')).toEqual({
      testsDiscovered: 4, testsFailed: 1, testsSkipped: 2, testsPassed: 1, passedTestNames: ['works'],
    });
    const duplicateTerminal = report.replace('{"type":"test","event":"ok","name":"works"}', '$&\n$&');
    expect(cargoTestOutput.parseReport!([duplicateTerminal], 'fixture')).toBeUndefined();
  });

  it('accepts Go parallel-test events but never credits a run that fails outside its test cases', () => {
    const events = [
      { Action: 'start' }, { Action: 'run', Test: 'TestParallel' },
      { Action: 'pause', Test: 'TestParallel' }, { Action: 'cont', Test: 'TestParallel' },
      { Action: 'pass', Test: 'TestParallel' }, { Action: 'pass' },
    ];
    expect(goTestOutput.parseReport!([goLog(events)], 'fixture')).toEqual({
      testsDiscovered: 1, testsFailed: 0, testsSkipped: 0, testsPassed: 1,
    });
    expect(goTestOutput.parseReport!([goLog([...events.slice(0, -1), { Action: 'fail' }])], 'fixture')).toBeUndefined();
  });

  it.each([
    { reporter: goTestOutput, report: goReport, invalid: goReport.split('\n').slice(0, -1).join('\n') },
    { reporter: jestOutput, report: jsReport, invalid: jsReport.replace('"numTodoTests":1', '"numTodoTests":0') },
    { reporter: vitestOutput, report: jsReport, invalid: jsReport.replace('"numPassedTests":1', '"numPassedTests":2') },
    { reporter: pytestOutput, report: junit, invalid: junit.replace('tests="3"', 'tests="4"') },
    { reporter: dotnetTestOutput, report: trx, invalid: trx.replace('total="3"', 'total="4"') },
  ])('reconciles mixed outcomes and rejects incomplete $reporter.id evidence', ({ reporter, report, invalid }) => {
    expect(reporter.parseReport!([report], 'fixture')).toEqual(mixed);
    expect(reporter.parseReport!([invalid], 'fixture')).toBeUndefined();
  });

  it.each([
    ['duplicate execution IDs', trx.replace('executionId="c"', 'executionId="b"')],
    ['missing summary', trx.replace(/<ResultSummary.*?<\/ResultSummary>/, '')],
    ['unrecognized outcome', trx.replace('NotExecuted', 'Unknown')],
    ['invalid counter', trx.replace('passed="1"', 'passed="-1"')],
  ])('rejects TRX with %s', (_case, report) => {
    expect(dotnetTestOutput.parseReport!([report], 'fixture')).toBeUndefined();
  });
});
