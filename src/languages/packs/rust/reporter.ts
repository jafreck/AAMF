import { z } from 'zod';
import type { TestReportCounts, TestReporter } from '../../contract.ts';
import { assertReport, InvalidReport } from '../../reporters.ts';
import { count, nonEmpty, zeroCounts } from '../shared.ts';

const cargoSuiteStart = z.object({ type: z.literal('suite'), event: z.literal('started'), test_count: count });
const cargoSuiteEnd = z.object({
  type: z.literal('suite'), event: z.enum(['ok', 'failed']), passed: count, failed: count, ignored: count,
});
const cargoTestEvent = z.object({
  type: z.literal('test'), event: z.enum(['started', 'ok', 'ignored', 'failed']), name: nonEmpty,
  stdout: z.string().optional(),
});

function parseCargoReport(output: string): TestReportCounts {
  const events: unknown[] = [];
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const row: unknown = JSON.parse(line);
    if (row && typeof row === 'object' && !Array.isArray(row)) {
      const record = row as Record<string, unknown>;
      if (record.type !== undefined) { events.push(row); continue; }
      if (typeof record.reason === 'string') continue;
    }
    throw new InvalidReport('Unrecognized cargo test output');
  }
  const all = zeroCounts();
  const open = new Set<string>();
  const finished = new Set<string>();
  let suites = 0;
  let openSuite = false;
  let current = zeroCounts();
  for (const value of events) {
    const row = value as { type?: unknown };
    if (row.type === 'suite') {
      if ((value as { event?: unknown }).event === 'started') {
        const { test_count } = cargoSuiteStart.parse(value);
        assertReport(!openSuite && !open.size, 'Nested cargo test suite');
        openSuite = true;
        finished.clear();
        current = { ...zeroCounts(), total: test_count };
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
        if (event.event === 'ok') current.passed++;
        else if (event.event === 'ignored') current.skipped++;
        else current.failed++;
      }
    } else {
      throw new InvalidReport('Unknown cargo test event');
    }
  }
  assertReport(suites > 0 && !openSuite && !open.size, 'Incomplete cargo test suite');
  return all;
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
  async parse(_job, stdout) {
    return parseCargoReport(stdout);
  },
};
