import { readFile } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { SaxesParser } from 'saxes';
import { z } from 'zod';
import type { Spec } from '../../configuration.ts';
import type { Attribution, TestIdentity } from '../../contracts.ts';
import { preservesPosixMode, toPosixPath } from '../../platform.ts';
import { files } from '../../verification/tree.ts';
import type {
  EnvironmentAdapter,
  IndexingAdapter,
  LanguagePack,
  ManifestAdapter,
  ManifestDeclaration,
  ParsedManifest,
  TestReportCounts,
  TestReporter,
  ToolJob,
} from '../contract.ts';
import { assertReport, duplicateTest, InvalidReport, NonAssertionFailure, passingTotals } from '../reporters.ts';

export const count = z.int().nonnegative();
export const nonEmpty = z.string().min(1);
export const attributes = z.record(z.string(), z.unknown());

export const envReference = (name: string) => (preservesPosixMode() ? `$${name}` : `%${name}%`);
export const quoteShellArg = (value: string) => (
  preservesPosixMode()
    ? `'${value.replaceAll("'", "'\\''")}'`
    : `"${value.replaceAll('"', '""')}"`
);

export const zeroCounts = () => ({ total: 0, passed: 0, skipped: 0, failed: 0 });

export const defaultEnvironment = (overrides: Partial<EnvironmentAdapter> = {}): EnvironmentAdapter => ({
  cacheEnv: { XDG_CACHE_HOME: 'cache' },
  cacheSeed: [],
  offlineEnv: {},
  localBinDirs: [],
  scopeGuardFiles: {},
  ...overrides,
});

export interface DeclarativePackOptions {
  readonly id: string;
  readonly extensions: string;
  readonly aliases?: string;
  readonly commands: Spec['target']['commands'];
  readonly scaffoldFiles: Readonly<Record<string, string>>;
  readonly scaffolder?: LanguagePack['scaffolder'];
  readonly lockfiles?: readonly string[];
  readonly gitignore?: readonly string[];
  readonly testPatterns?: readonly string[];
  readonly testFilename?: RegExp;
  readonly unitRootBarrels?: readonly string[];
  readonly moduleEntryNames?: readonly string[];
  readonly manifest?: ManifestAdapter;
  readonly environment?: Partial<EnvironmentAdapter>;
  readonly toolchain?: LanguagePack['toolchain'];
  readonly indexing?: IndexingAdapter;
  readonly sourceChecks?: LanguagePack['sourceChecks'];
  readonly testReporters?: readonly TestReporter[];
}

export function definePack(options: DeclarativePackOptions): LanguagePack {
  const extensions = options.extensions.split(' ').map(value => `.${value}`);
  const defaultTests = extensions.flatMap(ext => [`**/*.{test,spec}${ext}`, `**/{test,tests,__tests__,spec}/**/*${ext}`]);
  return {
    id: options.id,
    aliases: (options.aliases ?? '').split(' ').filter(Boolean),
    extensions,
    commands: options.commands,
    scaffoldFiles: options.scaffoldFiles,
    scaffolder: options.scaffolder,
    lockfiles: options.lockfiles ?? [],
    gitignore: options.gitignore ?? [],
    testPatterns: [...defaultTests, ...(options.testPatterns ?? [])],
    testFilename: options.testFilename,
    unitRootBarrels: options.unitRootBarrels ?? [],
    moduleEntryNames: options.moduleEntryNames ?? [],
    manifest: options.manifest,
    environment: defaultEnvironment(options.environment),
    toolchain: options.toolchain,
    indexing: options.indexing ?? {},
    sourceChecks: options.sourceChecks,
    testReporters: options.testReporters,
  };
}

export function attributeFromReport(
  job: ToolJob,
  report: TestReportCounts | undefined,
  error?: unknown,
): Attribution {
  if (!report) {
    if (error instanceof NonAssertionFailure) return { kind: 'unattributable', reason: 'non-assertion' };
    if (error instanceof SyntaxError || error instanceof InvalidReport || error instanceof z.ZodError) {
      return { kind: 'unattributable', reason: 'invalid-report' };
    }
    return { kind: 'unattributable', reason: 'no-identities' };
  }
  const { total, passed, skipped, failed, failedTests } = report;
  if (!failed || total !== passed + skipped + failed) return { kind: 'unattributable', reason: 'invalid-report' };
  if (!failedTests?.length) return { kind: 'unattributable', reason: 'no-identities' };
  if (failedTests.length !== failed || !failedTests.every(test => job.paths.includes(test.path))) {
    return { kind: 'unattributable', reason: 'invalid-report' };
  }
  const duplicate = duplicateTest(report);
  if (duplicate) return { kind: 'unattributable', reason: 'duplicate-name', test: duplicate };
  return { kind: 'attributed', tests: [...failedTests] };
}

export function locatePath(job: ToolJob, file: string): string | undefined {
  const direct = toPosixPath(relative(job.cwd, resolve(job.cwd, file)));
  if (job.paths.includes(direct)) return direct;
  const matches = job.paths.filter(candidate => direct.endsWith(`/${candidate}`) || candidate.endsWith(`/${direct}`));
  const longest = Math.max(0, ...matches.map(candidate => candidate.length));
  const best = matches.filter(candidate => candidate.length === longest);
  if (best.length === 1) return best[0];
  if (best.length > 1) return undefined;
  return direct && !direct.startsWith('../') && direct !== '..' ? direct : undefined;
}

export function choosePath(job: ToolJob, candidates: readonly (string | undefined)[]) {
  const defined = candidates.filter((file): file is string => file !== undefined);
  return defined.find(file => job.paths.includes(file)) ?? defined[0];
}

export function parseProjectXml(text: string, dotnet: boolean): ParsedManifest {
  const parser = new SaxesParser({ xmlns: false });
  const dependencies: ManifestDeclaration[] = [];
  const stack: string[] = [];
  let project: string | undefined;
  let content = '';
  parser.on('doctype', () => { throw new Error('Unsupported manifest doctype'); });
  parser.on('opentag', ({ name: element, attributes: attrs }) => {
    if (!stack.length && element !== (dotnet ? 'Project' : 'project')) throw new Error('Invalid project root');
    stack.push(element);
    content = '';
    if (element === 'PackageReference') dependencies.push({ name: nonEmpty.parse(attrs.Include ?? attrs.Update) });
  });
  parser.on('text', value => { content += value; });
  parser.on('cdata', value => { content += value; });
  parser.on('closetag', () => {
    const element = stack.pop();
    if (element === 'artifactId' && stack.at(-1) === 'dependency') dependencies.push({ name: nonEmpty.parse(content.trim()) });
    if ((dotnet && element === 'AssemblyName') || (!dotnet && element === 'artifactId' && stack.length === 1)) {
      project = nonEmpty.parse(content.trim());
    }
    content = '';
  });
  parser.write(text).close();
  return { name: project, dependencies };
}

export function parseXmlTestReport(text: string, trx: boolean): TestReportCounts {
  const result = zeroCounts();
  const parser = new SaxesParser({ xmlns: false });
  const suites: { start: { total: number; passed: number; skipped: number; failed: number }; counts: Record<string, string> }[] = [];
  const ids = new Set<string>();
  const number = (value: string) => {
    assertReport(/^\d+$/.test(value));
    return count.parse(Number(value));
  };
  let expected: Record<string, string> | undefined;
  let root = '';
  let inTest = false;
  let skipped = false;
  let completed = 0;
  parser.on('doctype', () => { throw new Error('Unsupported test report doctype'); });
  parser.on('opentag', ({ name, attributes: attrs }) => {
    if (!root) {
      assertReport(trx ? name === 'TestRun' : ['testsuite', 'testsuites'].includes(name));
      root = name;
    }
    if (trx) {
      if (name === 'Counters') {
        assertReport(!expected);
        expected = attrs;
      } else if (name === 'ResultSummary') {
        assertReport(!attrs.outcome || ['Completed', 'Passed', 'NotExecuted'].includes(attrs.outcome));
      } else if (name === 'UnitTestResult') {
        assertReport(attrs.outcome === 'Passed' || attrs.outcome === 'NotExecuted');
        if (attrs.executionId) {
          assertReport(!ids.has(attrs.executionId));
          ids.add(attrs.executionId);
        }
        result.total++;
        if (attrs.outcome === 'NotExecuted') result.skipped++;
        else result.passed++;
      }
    } else {
      assertReport(name !== 'error' && name !== 'failure');
      if (name === 'testsuite' || name === 'testsuites') {
        assertReport(!inTest && number(attrs.failures ?? '0') === 0 && number(attrs.errors ?? '0') === 0);
        suites.push({ start: { ...result }, counts: attrs });
      } else if (name === 'testcase') {
        assertReport(attrs.name && !inTest && suites.length);
        inTest = true;
        skipped = false;
        result.total++;
        result.passed++;
      } else if (name === 'skipped') {
        assertReport(inTest && !skipped);
        skipped = true;
        result.passed--;
        result.skipped++;
      }
    }
  });
  parser.on('closetag', ({ name }) => {
    if (name === 'testcase') inTest = false;
    if (!trx && (name === 'testsuite' || name === 'testsuites')) {
      const { start, counts } = suites.pop()!;
      if (name === 'testsuite' || counts.tests !== undefined) {
        assertReport(number(counts.tests) === result.total - start.total);
        completed++;
      }
      if (counts.skipped !== undefined) assertReport(number(counts.skipped) === result.skipped - start.skipped);
    }
  });
  parser.write(text).close();
  if (trx) {
    assertReport(expected && number(expected.total) === result.total && number(expected.passed) === result.passed
      && number(expected.failed) === 0);
    for (const key of ['error', 'timeout', 'aborted', 'notRunnable', 'disconnected', 'inconclusive']) {
      if (expected[key] !== undefined) assertReport(number(expected[key]) === 0);
    }
    if (expected.notExecuted !== undefined) assertReport(number(expected.notExecuted) === result.skipped);
    if (expected.executed !== undefined) assertReport(number(expected.executed) === result.passed);
  } else assertReport(completed > 0);
  return result;
}

export async function xmlSuiteTotals(job: ToolJob, dotnet: boolean, reports: string, prior?: Set<string>): Promise<TestReportCounts> {
  const ext = dotnet ? '.trx' : '.xml';
  const paths = (await files(reports)).filter(file => file.endsWith(ext)).map(file => join(reports, file));
  if (prior) for (const file of await files(job.cwd)) {
    if (/(^|\/)target\/surefire-reports\/[^/]+\.xml$/.test(file) && basename(file).startsWith('TEST-') && !prior.has(file)) {
      paths.push(join(job.cwd, file));
    }
  }
  assertReport(paths.length, `Missing ${ext} test report in ${relative(job.root, reports)}`);
  const result = zeroCounts();
  for (const file of paths) {
    const suite = parseXmlTestReport(await readFile(file, 'utf8'), dotnet);
    result.total += suite.total;
    result.passed += suite.passed;
    result.skipped += suite.skipped;
  }
  return result;
}

export const assertionReportSchema = passingTotals.extend({
  failed: count,
  failedTests: z.array(z.strictObject({ path: nonEmpty, name: nonEmpty })).optional(),
  passedTests: z.array(z.strictObject({ path: nonEmpty, name: nonEmpty })).optional(),
});

export function parseJsonTestReport(output: string, job: ToolJob): TestReportCounts {
  const report = assertionReportSchema.parse(JSON.parse(output));
  if (report.passedTests) {
    assertReport(report.passedTests.length === report.passed, 'Incomplete passedTests: expected one identity per passing test');
    assertReport(report.passedTests.every(test => job.paths.includes(test.path)), 'Invalid path in passedTests');
  }
  return report;
}

export const jsonReporter: TestReporter = {
  id: 'json',
  async parse(job, stdout) {
    return parseJsonTestReport(stdout, job);
  },
  attributeFailure(job, stdout) {
    try {
      return attributeFromReport(job, parseJsonTestReport(stdout, job));
    } catch (error) {
      return attributeFromReport(job, undefined, error);
    }
  },
};

export const junitReporter: TestReporter = {
  id: 'junit',
  prepareCommand(command) {
    if (/[;&|`$<>\n]/.test(command)) return command;
    const prefix = command.trim().replace(/^npx\s+/, '');
    if (/^ctest\b/.test(prefix)) return `${command} --output-junit "${envReference('AAMF_TEST_REPORT_DIR')}/tests.xml"`;
    return command;
  },
  async priorPaths(job, command) {
    if (/^mvn\b/.test(command) && !/[;&|`$<>\n]/.test(command)) return new Set(await files(job.cwd));
    return undefined;
  },
  async parse(job, _stdout, _stderr, reportsDir, prior) {
    return xmlSuiteTotals(job, false, reportsDir, prior);
  },
};

export type { TestIdentity };
