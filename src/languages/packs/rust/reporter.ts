import { basename, dirname, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { TestIdentity } from '../../../contracts.ts';
import type { TestReportCounts, TestReporter, ToolJob } from '../../contract.ts';
import { assertReport, InvalidReport } from '../../reporters.ts';
import { attributeFromReport, choosePath, count, locatePath, nonEmpty, zeroCounts } from '../shared.ts';

const cargoArtifact = z.object({
  reason: z.literal('compiler-artifact'),
  target: z.object({
    name: nonEmpty, kind: z.array(z.string()).default([]), src_path: nonEmpty, doc: z.boolean().default(false),
  }),
  executable: z.string().nullable().optional(),
});
const cargoSuiteStart = z.object({ type: z.literal('suite'), event: z.literal('started'), test_count: count });
const cargoSuiteEnd = z.object({
  type: z.literal('suite'), event: z.enum(['ok', 'failed']), passed: count, failed: count, ignored: count,
});
const cargoTestEvent = z.object({
  type: z.literal('test'), event: z.enum(['started', 'ok', 'ignored', 'failed']), name: nonEmpty,
  stdout: z.string().optional(),
});
type CargoArtifact = z.infer<typeof cargoArtifact>;
type CargoTarget = { kind: 'doc'; name: string } | { kind: 'binary'; target: string; executable: string };

function cargoTargets(stderr: string): CargoTarget[] {
  const targets: CargoTarget[] = [];
  for (const line of stderr.split('\n')) {
    const doc = /^\s*Doc-tests\s+(.+?)\s*$/.exec(line);
    if (doc) { targets.push({ kind: 'doc', name: doc[1] }); continue; }
    const running = /^\s*Running\s+(?:unittests\s+)?(.+?)\s+\(([^()]+)\)\s*$/.exec(line);
    if (running) targets.push({ kind: 'binary', target: running[1], executable: running[2] });
  }
  return targets;
}

function cargoArtifactFor(target: CargoTarget, artifacts: CargoArtifact[]) {
  if (target.kind === 'doc') {
    const normalized = target.name.replaceAll('-', '_');
    const matches = (item: CargoArtifact) => item.target.doc && item.target.name.replaceAll('-', '_') === normalized;
    return artifacts.find(item => matches(item) && item.target.kind.includes('lib'))
      ?? artifacts.find(matches);
  }
  const executable = basename(target.executable);
  return artifacts.find(item => item.executable && basename(item.executable) === executable);
}

function cargoDoctestPath(job: ToolJob, name: string, artifact: CargoArtifact | undefined) {
  const extracted = /^(.*?) - .+ \(line \d+\)$/.exec(name)?.[1];
  if (!extracted) return undefined;
  const direct = locatePath(job, extracted);
  if (direct && job.paths.includes(direct)) return direct;
  if (artifact) {
    const local = locatePath(job, relative(job.cwd, resolve(dirname(artifact.target.src_path), extracted)));
    if (local && job.paths.includes(local)) return local;
  }
  return direct;
}

function cargoPanicPath(stdout: string | undefined) {
  if (!stdout) return undefined;
  return /panicked at (?:'.*?', )?(.+?):\d+(?::\d+)?/.exec(stdout)?.[1];
}

function cargoTestPath(
  job: ToolJob,
  target: CargoTarget | undefined,
  artifact: CargoArtifact | undefined,
  event: z.infer<typeof cargoTestEvent>,
) {
  const candidates: (string | undefined)[] = [];
  if (target?.kind === 'doc') {
    const named = cargoDoctestPath(job, event.name, artifact);
    if (named) return named;
    if (artifact) candidates.push(locatePath(job, artifact.target.src_path));
  } else {
    if (artifact) candidates.push(locatePath(job, artifact.target.src_path));
    if (target) candidates.push(locatePath(job, target.target));
  }
  const panic = cargoPanicPath(event.stdout);
  if (panic) candidates.push(locatePath(job, panic));
  return choosePath(job, candidates);
}

function cargoIdentities(tests: { name: string; path?: string }[]): TestIdentity[] | undefined {
  return tests.every((test): test is TestIdentity => test.path !== undefined) ? tests : undefined;
}

function parseCargoReport(output: string, job: ToolJob, stderr = ''): TestReportCounts {
  const artifacts: CargoArtifact[] = [];
  const events: unknown[] = [];
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const row: unknown = JSON.parse(line);
    if (row && typeof row === 'object' && !Array.isArray(row)) {
      const record = row as Record<string, unknown>;
      if (record.type !== undefined) { events.push(row); continue; }
      if (record.reason === 'compiler-artifact') { artifacts.push(cargoArtifact.parse(row)); continue; }
      if (typeof record.reason === 'string') continue;
    }
    throw new InvalidReport('Unrecognized cargo test output');
  }
  const targets = cargoTargets(stderr);
  const all = zeroCounts();
  const lists: Record<'passed' | 'failed' | 'skipped', { name: string; path?: string }[]> = {
    passed: [], failed: [], skipped: [],
  };
  const open = new Set<string>();
  const finished = new Set<string>();
  let suites = 0;
  let suite = 0;
  let openSuite = false;
  let current = zeroCounts();
  let target: CargoTarget | undefined;
  let artifact: CargoArtifact | undefined;
  for (const value of events) {
    const row = value as { type?: unknown };
    if (row.type === 'suite') {
      if ((value as { event?: unknown }).event === 'started') {
        const { test_count } = cargoSuiteStart.parse(value);
        assertReport(!openSuite && !open.size, 'Nested cargo test suite');
        openSuite = true;
        finished.clear();
        current = { ...zeroCounts(), total: test_count };
        target = targets[suite];
        artifact = target && cargoArtifactFor(target, artifacts);
        suite++;
      } else {
        const end = cargoSuiteEnd.parse(value);
        assertReport(openSuite && !open.size && current.passed === end.passed && current.skipped === end.ignored
          && current.failed === end.failed && current.total === end.passed + end.ignored + end.failed
          && (end.event === 'ok') === (end.failed === 0), 'Incomplete or inconsistent cargo suite evidence');
        openSuite = false;
        all.total += current.total;
        all.passed += current.passed;
        all.skipped += current.skipped;
        all.failed += current.failed;
        suites++;
      }
    } else if (row.type === 'test') {
      const event = cargoTestEvent.parse(value);
      assertReport(openSuite && !finished.has(event.name), 'Cargo test event outside its suite');
      if (event.event === 'started') {
        assertReport(!open.has(event.name), 'Duplicate cargo test start');
        open.add(event.name);
      } else {
        assertReport(open.delete(event.name), 'Cargo test event without start');
        finished.add(event.name);
        const identity = { name: event.name, path: cargoTestPath(job, target, artifact, event) };
        if (event.event === 'ok') { current.passed++; lists.passed.push(identity); }
        else if (event.event === 'ignored') { current.skipped++; lists.skipped.push(identity); }
        else { current.failed++; lists.failed.push(identity); }
      }
    } else {
      throw new InvalidReport('Unknown cargo test event');
    }
  }
  assertReport(suites > 0 && !openSuite && !open.size, 'Incomplete cargo test suite');
  if (targets.length) assertReport(targets.length === suites, 'Cargo suite evidence does not match cargo targets');
  return {
    ...all,
    failedTests: cargoIdentities(lists.failed),
    passedTests: cargoIdentities(lists.passed),
    skippedTests: cargoIdentities(lists.skipped),
  };
}

export const cargoReporter: TestReporter = {
  id: 'cargo',
  prepareCommand(command) {
    if (/[;&|`$<>\n]/.test(command)) return command;
    const prefix = command.trim();
    if (!/^cargo(?:\s+\+\S+)?\s+test\b/.test(prefix)) return command;
    const at = command.search(/\s--(?:\s|$)/);
    const head = at === -1 ? command : command.slice(0, at);
    const tail = at === -1 ? '' : command.slice(at);
    return /--message-format\b/.test(head) ? command : `${head} --message-format=json${tail}`;
  },
  async parse(job, stdout, stderr) {
    return parseCargoReport(stdout, job, stderr);
  },
  attributeFailure(job, stdout, stderr) {
    try {
      return attributeFromReport(job, parseCargoReport(stdout, job, stderr));
    } catch (error) {
      return attributeFromReport(job, undefined, error);
    }
  },
};
