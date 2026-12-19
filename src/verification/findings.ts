import { z } from 'zod';
import { id, path, type Attribution, type Issue, type TestIdentity } from '../contracts.ts';

const text = z.string().trim().min(1);
const envelope = z.strictObject({
  findings: z.array(z.strictObject({
    id, severity: z.enum(['critical', 'major', 'minor', 'info']), category: text, message: text,
    repairPaths: z.array(path).nonempty().optional(), filePath: path.optional(), line: z.int().positive().optional(),
  })),
});

export class GateFailure extends Error {
  readonly findings: Issue[];
  readonly exitCode?: number;
  readonly failedTests?: TestIdentity[];

  constructor(message: string, findings: Issue[] = [], exitCode?: number, report?: Attribution) {
    super(message);
    this.findings = findings;
    this.exitCode = exitCode;
    if (report?.kind === 'attributed') this.failedTests = report.tests;
  }
}

export function commandOutput(stdout: string, oracle: boolean) {
  const prefix = oracle ? 'AAMF_ORACLE_FINDINGS_V1 ' : 'AAMF_GATE_FINDINGS_V1 ';
  const lines = stdout.split('\n');
  const markers = lines.filter(line => /^AAMF_(?:GATE|ORACLE)_FINDINGS/.test(line));
  if (!markers.length) return { stdout, findings: [], messages: [] };
  if (markers.length !== 1 || !markers[0].startsWith(prefix)) throw new Error('Invalid findings envelope');
  const { findings } = envelope.parse(JSON.parse(markers[0].slice(prefix.length)));
  const ids = new Set<string>();
  const scoped: Issue[] = [];
  for (const { repairPaths, id, message, severity, category } of findings) {
    if (ids.has(id)) throw new Error(`Duplicate finding: ${id}`);
    ids.add(id);
    // A diagnostic location never expands the authorized repair scope.
    if (repairPaths) {
      if (new Set(repairPaths).size !== repairPaths.length) throw new Error(`Duplicate repair path: ${id}`);
      scoped.push({ id, message, severity, category, paths: repairPaths, obligations: [] });
    }
  }
  return {
    stdout: lines.filter(line => line !== markers[0]).join('\n'), findings: scoped,
    messages: findings.map(({ id, message, filePath, line }) =>
      `${id}: ${message}${filePath ? ` (${filePath}${line ? `:${line}` : ''})` : ''}`),
  };
}
