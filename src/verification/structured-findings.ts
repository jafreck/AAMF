import { z } from 'zod';
import { GateFindingSchema, type GateFinding } from '../spec/contracts.js';
import { normalizeGitPath } from '../workspace/paths.js';

const ReportSchema = z.object({
  findings: z.array(GateFindingSchema.omit({ causedByChange: true })),
}).strict();

export function readStructuredGateFindings(stdout: string, marker: string, scope: string): GateFinding[] {
  const prefix = `${marker} `;
  const reports = stdout.split(/\r?\n/).filter((line) => line.startsWith(prefix));
  if (reports.length === 0) return [];
  const invalid = (message: string): GateFinding[] => [{
    id: `${scope}:invalid-report`, severity: 'critical', category: 'invalid-gate-findings', message,
  }];
  if (reports.length !== 1) return invalid('Expected one structured finding report per command');
  let payload: unknown;
  try {
    payload = JSON.parse(reports[0]!.slice(prefix.length));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return invalid('Structured finding report is not valid JSON');
  }
  const report = ReportSchema.safeParse(payload);
  if (!report.success) return invalid(`Invalid structured findings: ${report.error.message}`);
  const ids = new Set<string>();
  for (const finding of report.data.findings) {
    const paths = [...(finding.filePath === undefined ? [] : [finding.filePath]), ...(finding.repairPaths ?? [])];
    if (paths.some((path) => path === '.' || normalizeGitPath(path) !== path) || ids.has(finding.id)) {
      return invalid('Structured findings must have unique IDs and canonical repository-relative paths');
    }
    ids.add(finding.id);
  }
  return report.data.findings.map((finding) => ({ ...finding, id: `${scope}:${finding.id}` }));
}
