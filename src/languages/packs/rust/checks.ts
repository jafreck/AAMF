import { z } from 'zod';
import type { SourceCheckFinding, SourceCheckRequest, SourceChecks, SourceRule, ToolJob } from '../../contract.ts';
import { locatePath } from '../shared.ts';

const compilerSpan = z.object({
  file_name: z.string(),
  line_start: z.number().int().positive(),
  is_primary: z.boolean().optional(),
});

const compilerMessage = z.object({
  reason: z.literal('compiler-message'),
  message: z.object({
    level: z.string(),
    message: z.string(),
    code: z.object({ code: z.string() }).nullable().optional(),
    spans: z.array(compilerSpan).default([]),
  }),
});

const metadataSchema = z.object({
  packages: z.array(z.object({
    name: z.string(),
    source: z.string().nullable().optional(),
    targets: z.array(z.object({
      src_path: z.string(),
      kind: z.array(z.string()),
    })),
  })),
});

function ruleForCode(code: string | undefined): SourceRule | undefined {
  if (!code) return undefined;
  if (code === 'clippy::todo' || code === 'clippy::unimplemented') return 'stub';
  if (code === 'unsafe_code') return 'ffi';
  if (code === 'clippy::allow_attributes' || code === 'clippy::allow_attributes_without_reason') return 'lint-suppression';
  return undefined;
}

function clippyCommand(request: SourceCheckRequest): string {
  const flags: string[] = [];
  if (request.rules.includes('ffi') && request.ffi !== 'allow') flags.push('-F', 'unsafe_code');
  if (request.rules.includes('stub')) flags.push('-D', 'clippy::todo', '-D', 'clippy::unimplemented');
  if (request.rules.includes('lint-suppression')) flags.push('-D', 'clippy::allow_attributes');
  return ['cargo clippy --workspace --all-targets --message-format=json --', ...flags].join(' ');
}

function parseClippyOutput(stdout: string, job: ToolJob, allowedPaths: ReadonlySet<string>, rules: readonly SourceRule[]) {
  const findings: Record<SourceRule, SourceCheckFinding[]> = { stub: [], ffi: [], 'lint-suppression': [] };
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    const event = compilerMessage.safeParse(JSON.parse(trimmed));
    if (!event.success) continue;
    const { message } = event.data;
    if (message.level !== 'error') continue;
    const rule = ruleForCode(message.code?.code);
    if (!rule || !rules.includes(rule)) continue;
    const span = message.spans.find(item => item.is_primary) ?? message.spans[0];
    if (!span) continue;
    const file = locatePath(job, span.file_name);
    if (!file || !allowedPaths.has(file)) continue;
    findings[rule].push({ path: file, line: span.line_start, message: message.message });
  }
  return findings;
}

async function checkProhibitedDependencies(
  job: ToolJob,
  prohibited: readonly string[],
  allowedPaths: ReadonlySet<string>,
): Promise<SourceCheckFinding[]> {
  if (!prohibited.length) return [];
  const { stdout } = await job.run('cargo metadata --locked --offline --format-version 1', undefined, { readOnly: true });
  const parsed = metadataSchema.safeParse(JSON.parse(stdout));
  if (!parsed.success) return [];
  const blocked = new Set(prohibited.map(name => name.toLowerCase()));
  const findings: SourceCheckFinding[] = [];
  for (const pkg of parsed.data.packages) {
    if (!pkg.source || !blocked.has(pkg.name.toLowerCase())) continue;
    const fallback = [...allowedPaths][0];
    if (fallback) findings.push({ path: fallback, message: `Prohibited crate present in dependency graph: ${pkg.name}` });
  }
  return findings;
}

export const rustSourceChecks: SourceChecks = {
  rules: ['stub', 'ffi', 'lint-suppression'],
  async analyze(job, request) {
    const allowedPaths = new Set(request.paths);
    const { stdout } = await job.run(clippyCommand(request), undefined, { alternateExit: 101, readOnly: true });
    const findings = parseClippyOutput(stdout, job, allowedPaths, request.rules);
    if (request.rules.includes('ffi') && request.prohibitedDependencies.length) {
      findings.ffi.push(...await checkProhibitedDependencies(job, request.prohibitedDependencies, allowedPaths));
    }
    return {
      analyzer: 'rust-clippy/1',
      results: request.rules.map(rule => ({ rule, findings: findings[rule] })),
    };
  },
};
