import type { Issue, Verification } from '../contracts.ts';
import { activeSourceRules, requiredSourceRules, type Pack, type SourceCheckFinding, type SourceCheckReport,
  type SourceCheckResult, type SourceRule } from '../languages/index.ts';
import { applicableProfiles, digest, type Spec } from '../spec.ts';
import { GateFailure } from './findings.ts';
import type { Job } from './sandbox.ts';

function findingId(rule: SourceRule, finding: SourceCheckFinding, seen: Set<string>) {
  const base = digest('source-check-finding', [rule, finding.path, finding.line ?? 0, finding.message]).slice(0, 24);
  let id = base;
  let suffix = 2;
  while (seen.has(id)) { id = `${base}-${suffix}`; suffix += 1; }
  seen.add(id);
  return id;
}

function validFinding(finding: SourceCheckFinding, scope: ReadonlySet<string>) {
  return typeof finding === 'object' && finding !== null &&
    typeof finding.path === 'string' && scope.has(finding.path) &&
    (finding.line === undefined || (Number.isInteger(finding.line) && finding.line > 0)) &&
    typeof finding.message === 'string' && finding.message.trim().length > 0;
}

export async function sourceChecks(spec: Spec, subject: Pick<Verification, 'scope' | 'unit'>, job: Job, pack: Pack,
  waive: (id: string) => void) {
  const root = subject.unit?.root;
  const paths = job.paths.filter(file => pack.extensions.some(ext => file.endsWith(ext))
    && (!root || root === '.' || file.startsWith(`${root}/`))
    && !(subject.scope === 'task' && subject.unit && Object.hasOwn(subject.unit.wiring, file)));
  const required = new Set(requiredSourceRules(spec));
  const rules = activeSourceRules(spec, pack);
  const active = applicableProfiles(spec);
  const profiles = active.length ? active.map(({ name, defines, platform }) => ({ id: name, defines, platform }))
    : [{ id: 'default', defines: [] }];
  const analyzer = pack.sourceChecks;
  const supported = new Set<SourceRule>(analyzer?.rules ?? []);
  let report: SourceCheckReport | null = null;
  if (analyzer) {
    report = await analyzer.analyze(job, {
      paths, rules, profiles, ffi: spec.policy.ffi, prohibitedDependencies: spec.policy.prohibitedDependencies,
    });
    if (!report || typeof report.analyzer !== 'string' || !report.analyzer.trim() || !Array.isArray(report.results)) {
      throw new Error(`${pack.id} source-checks returned an invalid report`);
    }
  }
  const results = new Map<SourceRule, SourceCheckResult>();
  for (const result of report?.results ?? []) {
    if (!result || !supported.has(result.rule) || !rules.includes(result.rule) || results.has(result.rule) ||
        !Array.isArray(result.findings) ||
        (result.unavailable !== undefined && (typeof result.unavailable !== 'string' || !result.unavailable.trim()))) {
      throw new Error(`${pack.id} source-checks returned an invalid result`);
    }
    results.set(result.rule, result);
  }
  for (const rule of rules) {
    if (supported.has(rule) && !results.has(rule)) {
      throw new Error(`${pack.id} source-checks did not report ${rule}`);
    }
  }
  const waivers = new Set<string>();
  const issues: Issue[] = [];
  const scope = new Set(paths);
  const unavailable = (profile: string, rule: SourceRule, reason: string) => {
    const waiver = spec.policy.waivers.find(item => item.scope === `source-checks-unavailable:${rule}`);
    if (!waiver) throw new Error(`Source-checks unavailable (${profile}:${rule}): ${reason}`);
    waivers.add(waiver.id);
  };
  let checks = 0;
  for (const profile of profiles) {
    for (const rule of rules) {
      checks += 1;
      if (!supported.has(rule)) {
        if (required.has(rule)) unavailable(profile.id, rule, `No ${pack.id} source-checks support for ${rule}`);
        continue;
      }
      const result = results.get(rule)!;
      if (result.unavailable) {
        unavailable(profile.id, rule, result.unavailable);
        continue;
      }
      const seen = new Set<string>();
      for (const finding of result.findings) {
        if (!validFinding(finding, scope)) {
          throw new Error(`${pack.id} source-checks returned an invalid finding for ${rule}`);
        }
        const rawId = findingId(rule, finding, seen);
        issues.push({
          id: `${profile.id}.${rule}.${rawId}`, severity: 'major', category: rule,
          rawId, filePath: finding.path, line: finding.line, paths: [finding.path],
          obligations: [], message: `${finding.path}${finding.line ? `:${finding.line}` : ''}: ${finding.message}`,
        });
      }
    }
  }
  if (issues.length) throw new GateFailure(issues.map(issue => issue.message).join('\n'), issues);
  for (const id of waivers) waive(id);
  return `${report?.analyzer ?? 'unavailable'}: ${checks} checks covering ${paths.length} files` +
    [...waivers].map(id => `; waived by ${id}`).join('');
}
