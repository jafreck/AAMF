import { SaxesParser } from 'saxes';
import { parseSimpleShellCommand } from './lint-policy.js';
import type { LanguageTestOutput, TestFailure, TestReport } from './types.js';

export const TEST_REPORT_DIR_ENV = 'AAMF_TEST_REPORT_DIR';

type Outcome = 'passed' | 'failed' | 'skipped';
type JsonRecord = Record<string, unknown>;

const record = (value: unknown): JsonRecord | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : undefined;
const named = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const jsonLines = (text: string | undefined) => text?.trim().split(/\r?\n/).filter((line) => line.trim())
  .map((line) => record(JSON.parse(line) as unknown));

function results(outcomes: readonly Outcome[], passedTestNames?: readonly string[]): TestReport {
  return {
    testsDiscovered: outcomes.length,
    testsPassed: outcomes.filter((status) => status === 'passed').length,
    testsFailed: outcomes.filter((status) => status === 'failed').length,
    testsSkipped: outcomes.filter((status) => status === 'skipped').length,
    ...(passedTestNames?.length ? { passedTestNames } : {}),
  };
}

function failureMatch(pattern: RegExp, line: string): TestFailure | undefined {
  const match = pattern.exec(line);
  return match?.[1] ? { subject: match[1], reason: (match[2] ?? '').trim() || 'test failed' } : undefined;
}

// Only instrument a simple, direct invocation. Explicit shell wrappers must produce the chosen report themselves.
function direct(command: string, executable: RegExp): boolean {
  return executable.test(command) && parseSimpleShellCommand(command) !== undefined;
}

export const cargoTestOutput: LanguageTestOutput = {
  id: 'cargo',
  reportInstructions: 'Configure Cargo to emit libtest JSON, for example `cargo +nightly test -- -Z unstable-options --format json`; stable libtest console output cannot certify tests.',
  parseReport([stdout]) {
    const all: Outcome[] = [];
    const names = new Map<string, Outcome[]>();
    let suite: { total: unknown; tests: Map<string, Outcome | null> } | undefined;
    let completed = 0;
    for (const row of jsonLines(stdout) ?? []) {
      if (!row) return undefined;
      if (row['type'] === 'suite' && row['event'] === 'started' && !suite) {
        suite = { total: row['test_count'], tests: new Map() };
        continue;
      }
      if (!suite) return undefined;
      if (row['type'] === 'suite' && (row['event'] === 'ok' || row['event'] === 'failed')) {
        const values = [...suite.tests.values()];
        const outcomes = values.filter((value): value is Outcome => value !== null);
        const r = results(outcomes);
        const measured = row['measured'];
        if (typeof measured !== 'number' || !Number.isSafeInteger(measured) || measured < 0
            || values.length !== outcomes.length || suite.total !== outcomes.length
            || row['passed'] !== r.testsPassed || row['failed'] !== r.testsFailed
            || row['ignored'] !== r.testsSkipped - measured || (row['event'] === 'ok') !== (r.testsFailed === 0)) return undefined;
        all.push(...outcomes);
        for (const [name, outcome] of suite.tests) {
          if (!outcome) return undefined;
          const previous = names.get(name) ?? [];
          previous.push(outcome);
          names.set(name, previous);
        }
        completed++;
        suite = undefined;
        continue;
      }
      const { name, event, type } = row;
      if (!named(name) || (type !== 'test' && type !== 'bench')) return undefined;
      if (type === 'test' && event === 'started' && !suite.tests.has(name)) suite.tests.set(name, null);
      else if (suite.tests.get(name) !== null) return undefined;
      else if (type === 'bench' || event === 'ignored') suite.tests.set(name, 'skipped');
      else if (event === 'ok') suite.tests.set(name, 'passed');
      else if (event === 'failed') suite.tests.set(name, 'failed');
      else if (event !== 'timeout') return undefined;
    }
    return !suite && completed ? results(all, [...names]
      .filter(([, values]) => values.length === 1 && values[0] === 'passed').map(([name]) => name)) : undefined;
  },
  parseFailure: (line) => failureMatch(/^test\s+(\S+)\s+\.\.\.\s+FAILED\b(.*)$/, line),
  isSummary: (line) => /^(?:test result:\s*(?:ok|FAILED)\b|failures:\s*$)/i.test(line),
};

export const goTestOutput: LanguageTestOutput = {
  id: 'go',
  reportInstructions: 'Use `go test -json -count=1` and preserve the complete structured stdout stream.',
  prepare(command) {
    if (!direct(command, /^\s*go\s+test(?:\s|$)/)) return command;
    const flags = [
      ...(/(?:^|\s)-json(?:\s|$)/.test(command) ? [] : ['-json']),
      ...(/(?:^|\s)-count(?:[=\s]|$)/.test(command) ? [] : ['-count=1']),
    ];
    return flags.length ? command.replace(/\bgo\s+test\b/, `$& ${flags.join(' ')}`) : command;
  },
  parseReport([stdout]) {
    const packages = new Map<string, { done: boolean; tests: Map<string, Outcome | null> }>();
    let packageFailed = false;
    for (const row of jsonLines(stdout) ?? []) {
      const pkg = row?.['Package'];
      const action = row?.['Action'];
      if (!named(pkg)) return undefined;
      const test = row?.['Test'];
      if (test !== undefined && !named(test)) return undefined;
      if (action === 'start' && test === undefined && !packages.has(pkg)) {
        packages.set(pkg, { done: false, tests: new Map() });
        continue;
      }
      const state = packages.get(pkg);
      if (!state || state.done) return undefined;
      if (action === 'output') {
        if (typeof row?.['Output'] !== 'string') return undefined;
        continue;
      }
      const terminal = action === 'pass' ? 'passed' : action === 'fail' ? 'failed' : action === 'skip' ? 'skipped' : undefined;
      if (!test) {
        if (!terminal) return undefined;
        if (terminal === 'failed') packageFailed = true;
        state.done = true;
      } else if (action === 'run' && !state.tests.has(test)) {
        state.tests.set(test, null);
      } else if (state.tests.get(test) !== null) {
        return undefined;
      } else if (terminal) {
        state.tests.set(test, terminal);
      } else if (action === 'bench') {
        state.tests.set(test, 'skipped');
      } else if (action !== 'pause' && action !== 'cont') {
        return undefined;
      }
    }
    const all: Outcome[] = [];
    for (const { done, tests } of packages.values()) {
      if (!done) return undefined;
      for (const outcome of tests.values()) {
        if (!outcome) return undefined;
        all.push(outcome);
      }
    }
    // A package-level failure may be outside a test (for example, in TestMain).
    return packages.size && (!packageFailed || all.includes('failed')) ? results(all) : undefined;
  },
  parseFailure: (line) => failureMatch(/^---\s+FAIL:\s+(\S+)(.*)$/, line),
};

function jsReport([report]: readonly string[]): TestReport | undefined {
  const json = report ? record(JSON.parse(report) as unknown) : undefined;
  if (!json || !Array.isArray(json['testResults']) || typeof json['success'] !== 'boolean') return undefined;
  const outcomes: Outcome[] = [];
  let todo = 0;
  for (const suite of json['testResults'] as unknown[]) {
    const file = record(suite);
    if (!file || !named(file['name']) || !Array.isArray(file['assertionResults'])) return undefined;
    for (const item of file['assertionResults'] as unknown[]) {
      const test = record(item);
      if (!test || !named(test['fullName'])) return undefined;
      const status = test['status'];
      if (status === 'todo') todo++;
      if (status === 'passed' || status === 'failed') outcomes.push(status);
      else if (status === 'pending' || status === 'skipped' || status === 'todo' || status === 'disabled') outcomes.push('skipped');
      else return undefined;
    }
  }
  const r = results(outcomes);
  return json['numTotalTests'] === r.testsDiscovered
    && json['numPassedTests'] === r.testsPassed
    && json['numFailedTests'] === r.testsFailed
    && json['numPendingTests'] === r.testsSkipped - todo && json['numTodoTests'] === todo
    && (json['success'] || r.testsFailed > 0)
    ? r : undefined;
}

function prepareJs(command: string, binary: 'jest' | 'vitest', outputFlag: string): string {
  const path = `"$${TEST_REPORT_DIR_ENV}/${binary}.json"`;
  if (direct(command, new RegExp(`^\\s*(?:(?:npx|npm\\s+exec)\\s+)?${binary}(?:\\s|$)`))) return `${command} ${outputFlag}${path}`;
  if (direct(command, /^\s*npm\s+(?:test|run(?:-script)?\s+test)(?:\s|$)/)) {
    return `${command}${/\s--(?:\s|$)/.test(command) ? '' : ' --'} ${outputFlag}${path}`;
  }
  return command;
}

export const jestOutput: LanguageTestOutput = {
  id: 'jest',
  files: 'jest.json',
  reportInstructions: 'Write Jest JSON to `$AAMF_TEST_REPORT_DIR/jest.json`.',
  prepare: (command) => prepareJs(command, 'jest', '--json --outputFile='),
  parseReport: jsReport,
};

export const vitestOutput: LanguageTestOutput = {
  id: 'vitest',
  files: 'vitest.json',
  reportInstructions: 'Write Vitest JSON to `$AAMF_TEST_REPORT_DIR/vitest.json`.',
  prepare: (command) => prepareJs(command, 'vitest', '--reporter=json --outputFile.json='),
  parseReport: jsReport,
};

interface ReportElement {
  readonly localName: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: ReportElement[];
}

const elements = (node: ReportElement, name: string) => node.children.filter((child) => child.localName === name);
const attr = (node: ReportElement, name: string) => node.attributes[name];

function readXml(text: string): ReportElement | undefined {
  const stack: ReportElement[] = [];
  let root: ReportElement | undefined;
  const parser = new SaxesParser({ xmlns: true });
  parser.on('doctype', () => { throw new Error('Test report XML must not declare a DTD'); });
  parser.on('opentag', (tag) => {
    const node: ReportElement = {
      localName: tag.local,
      attributes: Object.fromEntries(Object.values(tag.attributes).filter((attribute) => !attribute.uri)
        .map((attribute) => [attribute.local, attribute.value])),
      children: [],
    };
    const parent = stack.at(-1);
    if (parent) parent.children.push(node);
    else root = node;
    stack.push(node);
  });
  parser.on('closetag', () => { stack.pop(); });
  parser.write(text).close();
  return root;
}

function metric(node: ReportElement, attribute: string): number | undefined {
  const value = attr(node, attribute);
  if (!value || !/^\d+$/.test(value)) return undefined;
  const count = Number(value);
  return Number.isSafeInteger(count) ? count : undefined;
}

export const pytestOutput: LanguageTestOutput = {
  id: 'pytest',
  files: 'junit.xml',
  reportInstructions: 'Write pytest JUnit XML to `$AAMF_TEST_REPORT_DIR/junit.xml`.',
  prepare: (command) => direct(command, /^\s*(?:pytest|python(?:3)?\s+-m\s+pytest)(?:\s|$)/)
    ? `${command} --junitxml="$${TEST_REPORT_DIR_ENV}/junit.xml"` : command,
  parseReport([report]) {
    const root = report && readXml(report);
    const suites = root && (root.localName === 'testsuite' ? [root] : root.localName === 'testsuites' ? elements(root, 'testsuite') : []);
    if (!suites || !suites.length) return undefined;
    const all: Outcome[] = [];
    for (const suite of suites) {
      const outcomes: Outcome[] = [];
      for (const test of elements(suite, 'testcase')) {
        if (!named(attr(test, 'name'))) return undefined;
        const failures = elements(test, 'failure').length + elements(test, 'error').length;
        const skipped = elements(test, 'skipped').length;
        if (failures + skipped > 1) return undefined;
        outcomes.push(failures ? 'failed' : skipped ? 'skipped' : 'passed');
      }
      const r = results(outcomes);
      const failures = metric(suite, 'failures');
      const errors = metric(suite, 'errors');
      if (metric(suite, 'tests') !== r.testsDiscovered || metric(suite, 'skipped') !== r.testsSkipped
          || failures === undefined || errors === undefined || failures + errors !== r.testsFailed) return undefined;
      all.push(...outcomes);
    }
    return results(all);
  },
};

export const dotnetTestOutput: LanguageTestOutput = {
  id: 'dotnet',
  files: /\.trx$/i,
  reportInstructions: 'Write VSTest TRX reports to `$AAMF_TEST_REPORT_DIR`.',
  prepare: (command) => direct(command, /^\s*dotnet\s+test(?:\s|$)/)
    ? `${command} --logger trx --results-directory "$${TEST_REPORT_DIR_ENV}"` : command,
  parseReport(reports) {
    const all: Outcome[] = [];
    for (const report of reports) {
      const root = readXml(report);
      if (root?.localName !== 'TestRun') return undefined;
      const [summary, duplicate] = elements(root, 'ResultSummary');
      const [counters] = summary ? elements(summary, 'Counters') : [];
      const [list] = elements(root, 'Results');
      if (!summary || duplicate || !counters) return undefined;
      const outcomes: Outcome[] = [];
      const ids = new Set<string>();
      for (const test of list ? elements(list, 'UnitTestResult') : []) {
        const id = attr(test, 'executionId');
        const outcome = attr(test, 'outcome');
        if (!named(id) || ids.has(id) || !named(attr(test, 'testName'))) return undefined;
        ids.add(id);
        if (outcome === 'Passed') outcomes.push('passed');
        else if (outcome === 'NotExecuted' || outcome === 'Inconclusive') outcomes.push('skipped');
        else if (['Failed', 'Error', 'Timeout', 'Aborted'].includes(outcome ?? '')) outcomes.push('failed');
        else return undefined;
      }
      const r = results(outcomes);
      if (metric(counters, 'total') !== r.testsDiscovered || metric(counters, 'passed') !== r.testsPassed
          || (r.testsFailed === 0 && !['Completed', 'Passed'].includes(attr(summary, 'outcome') ?? ''))) return undefined;
      all.push(...outcomes);
    }
    return results(all);
  },
};
