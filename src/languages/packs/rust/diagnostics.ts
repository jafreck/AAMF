import type { Verification } from '../../../contracts.ts';

const INTERMEDIATE_SCOPES: ReadonlySet<Verification['scope']> = new Set(['scaffold', 'unit']);
const UNUSED_DEPENDENCY_HEADER = /^warning: unused (?:(?:build|dev) )?dependency `[^`]+`\s*$/;
const DIAGNOSTIC_BODY_LINE = /^(?:\s*(?:-->|:::)\s|\s*\d*\s*\||\s*(?:=\s+)?(?:note|help):\s|\s*\d+\s*[-+~](?:\s|$)|\s*\.\.\.\s*$)/;
const MANIFEST_SUMMARY = /^(warning: `[^`]+` \(manifest\) generated )(\d+)( warning)(s?)(.*)$/;
const RESET_BOUNDARY = /^(?:\s*(?:Compiling|Checking|Finished|Running|Doc-tests)\s|warning: `[^`]+` \((?!manifest\))[^)]+\) generated \d+ warning)/;

export function filterRustDiagnostics(output: string, scope: Verification['scope']): string {
  if (
    !INTERMEDIATE_SCOPES.has(scope)
    || !output.includes('warning: unused ')
    || !output.includes('dependency `')
  ) {
    return output;
  }
  const lines = output.split('\n');
  const kept: string[] = [];
  let skipping = false;
  let removed = 0;

  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (skipping) {
      if (DIAGNOSTIC_BODY_LINE.test(line)) continue;
      skipping = false;
      if (line === '') continue;
    }
    if (UNUSED_DEPENDENCY_HEADER.test(line)) {
      skipping = true;
      removed++;
      continue;
    }
    const summary = MANIFEST_SUMMARY.exec(line);
    if (summary && removed > 0) {
      const remaining = Number(summary[2]) - removed;
      removed = 0;
      if (remaining <= 0) continue;
      const eol = raw.endsWith('\r') ? '\r' : '';
      kept.push(`${summary[1]}${remaining}${summary[3]}${remaining === 1 ? '' : 's'}${eol}`);
      continue;
    }
    if (removed > 0 && RESET_BOUNDARY.test(line)) removed = 0;
    kept.push(raw);
  }
  return kept.join('\n');
}
