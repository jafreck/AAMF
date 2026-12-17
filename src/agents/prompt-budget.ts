import type { GateFinding } from '../spec/contracts.js';

export interface DiagnosticPack {
  readonly attempt: number;
  readonly reason: string;
  readonly failedDiff?: string;
  readonly commandOutput?: string;
  readonly findings?: readonly GateFinding[];
}

export function truncateUtf8(text: string, maxBytes: number, suffix = ''): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf-8') <= maxBytes) return text;
  if (Buffer.byteLength(suffix, 'utf-8') > maxBytes) {
    return truncateUtf8(suffix, maxBytes);
  }
  const buf = Buffer.from(text, 'utf-8');
  let cut = Math.min(maxBytes - Buffer.byteLength(suffix, 'utf-8'), buf.length);
  while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) cut--;
  return buf.subarray(0, cut).toString('utf-8') + suffix;
}

/** Keep whole UTF-8 lines and an explicit, byte-bounded inventory omission notice. */
export function budgetPromptLines(
  items: readonly string[],
  options: { readonly maxBytes: number; readonly moduleDocsDir: string; readonly unit?: string; readonly empty?: string },
): string {
  const { maxBytes, moduleDocsDir, unit = '', empty = '' } = options;
  if (items.length === 0) return truncateUtf8(empty, maxBytes);
  const full = items.join('\n');
  if (Buffer.byteLength(full, 'utf-8') <= maxBytes) return full;

  const notice = (count: number): string =>
    `... (${count}${unit ? ` ${unit}` : ''} omitted; full inventory available in moduleDocsDir: ${moduleDocsDir})`;
  const worstNoticeBytes = Buffer.byteLength(`\n${notice(items.length)}`, 'utf-8');
  const contentBudget = Math.max(0, maxBytes - worstNoticeBytes);
  const kept: string[] = [];
  let usedBytes = 0;
  for (const item of items) {
    const lineBytes = Buffer.byteLength(item, 'utf-8') + (kept.length > 0 ? 1 : 0);
    if (usedBytes + lineBytes > contentBudget) break;
    kept.push(item);
    usedBytes += lineBytes;
  }
  const omission = notice(items.length - kept.length);
  if (kept.length === 0) return truncateUtf8(omission, maxBytes);
  return `${kept.join('\n')}\n${omission}`;
}

export function renderDiagnosticPack(pack: DiagnosticPack): string {
  const sections = [`## Retry Diagnostics (Attempt ${pack.attempt})`, `**Failure Reason**: ${pack.reason}`];
  if (pack.findings?.length) {
    const lines = ['### Findings'];
    for (const f of pack.findings) {
      const loc = f.filePath
        ? f.line !== undefined ? ` (${f.filePath}:${f.line})` : ` (${f.filePath})`
        : '';
      const repair = f.repairPaths?.length ? ` [repair: ${f.repairPaths.join(', ')}]` : '';
      const fix = f.suggestedFix ? ` — Suggested fix: ${f.suggestedFix}` : '';
      lines.push(`- [\`${f.id}\`] **${f.severity.toUpperCase()}** (${f.category})${loc}${repair}: ${f.message}${fix}`);
    }
    sections.push(lines.join('\n'));
  }
  if (pack.failedDiff?.trim()) sections.push(`### Failed Diff\n\n\`\`\`diff\n${pack.failedDiff.trimEnd()}\n\`\`\``);
  if (pack.commandOutput?.trim()) sections.push(`### Verification Output\n\n\`\`\`\n${pack.commandOutput.trimEnd()}\n\`\`\``);
  return sections.join('\n\n');
}
