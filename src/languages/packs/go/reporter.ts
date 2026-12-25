import type { TestReportCounts, TestReporter } from '../../contract.ts';
import { assertReport } from '../../reporters.ts';
import { zeroCounts } from '../shared.ts';

function parseGoStream(output: string): TestReportCounts {
  const all = zeroCounts();
  const open = new Set<string>();
  const finished = new Set<string>();
  const passing = new Set<string>();
  let suites = 0;
  for (const line of output.trim().split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    const { Action, Test, Package } = row;
    assertReport(typeof Package === 'string' && Package && (Test === undefined || (typeof Test === 'string' && Test)));
    const key = Test ? `${Package}:${Test}` : Package;
    if (Action === 'start' || Action === 'run') {
      assertReport(!open.has(key) && !finished.has(key) && (Test ? Action === 'run' && open.has(Package) : Action === 'start'));
      open.add(key);
    } else if (Action === 'pass' || Action === 'skip') {
      assertReport(open.has(Package) && open.delete(key));
      finished.add(key);
      if (!Test) {
        assertReport(Action !== 'skip' || !passing.has(Package));
        suites++;
      } else {
        all.total++;
        if (Action === 'pass') {
          passing.add(Package);
          all.passed++;
        } else all.skipped++;
      }
    } else {
      assertReport(open.has(Package) && ['output', 'pause', 'cont', 'bench'].includes(Action));
    }
  }
  assertReport(suites && !open.size);
  return all;
}

export const goReporter: TestReporter = {
  id: 'go',
  prepareCommand(command) {
    if (/[;&|`$<>\n]/.test(command)) return command;
    const prefix = command.trim();
    if (/^go test\b/.test(prefix) && !command.includes('-json')) {
      return command.replace('go test', 'go test -json');
    }
    return command;
  },
  async parse(_job, stdout) {
    return parseGoStream(stdout);
  },
};
