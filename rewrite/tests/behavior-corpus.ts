export const baseline = '8b54c5b506ba8f70510f0c1fbdb137022df4bdbc';
export const packIds = [
  'c', 'cpp', 'objective-c', 'rust', 'zig', 'csharp', 'java', 'kotlin', 'scala', 'elixir', 'haskell',
  'dart', 'go', 'typescript', 'javascript', 'python', 'swift', 'ruby', 'php', 'lua', 'r',
];
export const gates = {
  scaffold: ['manifest-policy', 'scaffold-build'],
  task: ['manifest-policy', 'source-policy', 'task-build', 'task-test', 'task-lint'],
  unit: ['manifest-policy', 'source-policy', 'unit-build', 'unit-boundary', 'unit-test', 'unit-lint', 'oracle-unit', 'oracle-slice'],
  workspace: ['manifest-policy', 'source-policy', 'workspace-build', 'workspace-test', 'workspace-lint', 'workspace-format',
    'oracle-verify', 'oracle-differential', 'oracle-policy', 'oracle-mutation'],
  cold: ['manifest-policy', 'source-policy', 'cold-build', 'cold-test', 'cold-lint', 'cold-format',
    'oracle-verify', 'oracle-differential', 'oracle-policy', 'oracle-mutation'],
};
export const options = {
  preflight: ['--json', '--skip-index'],
  run: ['--until', '--dry-run'],
  resume: ['--from-safe-point', '--until'],
  retry: ['--guidance', '--model'],
  adopt: ['--message'],
  export: ['--ref', '--expect'],
};

interface Scenario {
  name: string;
  args: string[];
  status: number;
  output?: RegExp;
  missingSource?: boolean;
  preflight?: boolean;
  noConfig?: boolean;
}

const missingRun = /ledger|run\.db|database|existing run|missing run|no run|not initialized/i;
export const corpus: Scenario[] = [
  { name: 'version', args: ['--version'], status: 0, output: /^\d+\.\d+\.\d+/, noConfig: true },
  { name: 'unknown option', args: ['run', '--not-an-option'], status: 1, output: /unknown option/i },
  { name: 'ready', args: ['preflight', '--json', '--skip-index'], status: 0, preflight: true },
  { name: 'absent source', args: ['preflight', '--json', '--skip-index'], status: 1, preflight: true, missingSource: true },
  { name: 'project only', args: ['run', '--dry-run', '--until', 'plan', '--log-level', 'info'], status: 0, output: /dry[- ]?run/i },
  { name: 'invalid level', args: ['run', '--dry-run', '--log-level', 'loud'], status: 1, output: /invalid|log.level|loud/i },
  { name: 'invalid stop', args: ['run', '--until', 'nonsense'], status: 1, output: /unsupported|invalid|until|boundary/i },
  { name: 'resume without state', args: ['resume', '--from-safe-point', 'plan', '--until', 'verified'], status: 1, output: missingRun },
  { name: 'retry without state', args: ['retry', 'add', '--guidance', 'Check domain', '--model', 'test'], status: 1, output: missingRun },
  { name: 'adopt without state', args: ['adopt', 'fix.patch', '--message', 'Fix addition'], status: 1, output: missingRun },
  { name: 'export without state', args: ['export', 'head', '--ref', 'refs/heads/port', '--expect', '0'.repeat(40)], status: 1, output: missingRun },
];
