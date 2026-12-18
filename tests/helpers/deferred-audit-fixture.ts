import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function inspectDeferredAuditFixtureFiles(
  role: string | undefined, runner: { cwd: string; stdin?: string }, output: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (role !== 'auditor' || !output.coverage || typeof output.coverage !== 'object') return output;
  const section = runner.stdin?.split('### Required Deferred Task Coverage\n\n')[1]?.split('\n\n')[0];
  if (!section) return output;
  const files = Array.from(section.matchAll(/^- `([^`\n]+)`$/gm), match => match[1]!);
  await Promise.all(files.map(file => readFile(join(runner.cwd, file), 'utf8')));
  const coverage = output.coverage;
  const checked = 'checkedFiles' in coverage && Array.isArray(coverage.checkedFiles) ? coverage.checkedFiles : [];
  return { ...output, coverage: { ...coverage, checkedFiles: [...new Set([...checked, ...files])] } };
}
