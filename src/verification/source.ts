import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { id, issue, path, type Issue, type Verification } from '../contracts.ts';
import { capabilities, type Pack } from '../languages/index.ts';
import { applicableProfiles, digest, type Spec } from '../spec.ts';
import { GateFailure } from './findings.ts';
import { inspectScript, type Rule } from './javascript.ts';
import type { Job } from './sandbox.ts';

const text = z.string().trim().min(1);
const finding = z.strictObject({ id, path, line: z.int().positive().optional(), message: text, sourceRef: issue.shape.sourceRef });
const check = z.strictObject({
  profile: id, rule: z.enum(['stub', 'ffi', 'lint-suppression']),
  status: z.enum(['complete', 'unavailable']), reason: text.optional(),
  coveredPaths: z.array(path).optional(), findings: z.array(finding).optional(),
});
const report = z.strictObject({
  version: z.literal(1), requestId: text, treeOid: text, profileId: text, analyzer: text, checks: z.array(check),
});

async function builtin(spec: Spec, pack: Pack, job: Job, paths: string[], profiles: string[], rules: Rule[]) {
  const scripts = [];
  if (capabilities(pack).policy === 'builtin') {
    for (const file of paths) {
      const contents = new TextDecoder('utf8', { fatal: true }).decode(await readFile(join(job.cwd, file)));
      scripts.push(inspectScript(file, contents, spec.policy.ffi === 'allow-internal'));
    }
  }
  const checks: z.infer<typeof check>[] = [];
  for (const profile of profiles) {
    for (const rule of rules) {
      const results = scripts.map(inspect => inspect(rule));
      const findings = results.flatMap(result => result.findings).map(item => ({
        ...item, id: digest('source-finding', [item.path, item.id]),
      }));
      const reason = !scripts.length ? `No built-in analyzer for ${pack.id} source in scope`
        : results.some(result => result.unavailable) ? 'Non-literal module resolution' : undefined;
      checks.push({ profile, rule, findings, reason, status: reason ? 'unavailable' : 'complete', coveredPaths: paths });
    }
  }
  return { analyzer: 'builtin/1', checks };
}

export async function sourcePolicy(spec: Spec, subject: Pick<Verification, 'scope' | 'unit'>, job: Job, pack: Pack, profileId: string,
  waive: (id: string) => void) {
  const root = subject.unit?.root;
  const paths = job.paths.filter(file => pack.extensions.some(ext => file.endsWith(ext))
    && (!root || root === '.' || file.startsWith(`${root}/`))
    && !(subject.scope === 'task' && subject.unit && Object.hasOwn(subject.unit.wiring, file)));
  const rules: Rule[] = ['stub'];
  if (spec.policy.ffi !== 'allow') rules.push('ffi');
  if (spec.policy.strictDeadCodeLint) rules.push('lint-suppression');
  const active = applicableProfiles(spec);
  const profiles = active.length ? active.map(({ name, defines, platform }) => ({ id: name, name, defines, platform }))
    : [{ id: 'default', defines: [] }];
  const input = {
    version: 1, treeOid: job.tree, profileId, paths, profiles, rules, language: pack.id,
    commands: { ...pack.commands, ...spec.target.commands }, ffi: spec.policy.ffi,
  };
  const requestId = digest('source-policy', input);
  const command = spec.policy.sourcePolicyCommand;
  async function external(value: string) {
    const { stdout } = await job.run(value, {}, { readOnly: true, stdin: JSON.stringify({ requestId, ...input }) + '\n' });
    const result = report.parse(JSON.parse(stdout));
    if (result.requestId !== requestId || result.treeOid !== job.tree || result.profileId !== profileId) {
      throw new Error('Source-policy analyzer identity mismatch');
    }
    return result;
  }
  const { checks, analyzer } = command ? await external(command) : await builtin(spec, pack, job, paths, profiles.map(p => p.id), rules);
  const expected = new Set(profiles.flatMap(p => rules.map(rule => `${p.id}:${rule}`)));
  const waivers = new Set<string>();
  const issues: Issue[] = [];
  const scope = new Set(paths);
  for (const item of checks) {
    const key = `${item.profile}:${item.rule}`;
    if (!expected.delete(key)) throw new Error(`Unexpected source-policy check: ${key}`);
    const covered = new Set(item.coveredPaths);
    if (covered.size !== (item.coveredPaths?.length ?? 0) || [...covered].some(file => !scope.has(file))) {
      throw new Error(`Invalid source-policy paths: ${key}`);
    }
    if (item.status === 'complete') {
      if (!item.findings || !item.coveredPaths || covered.size !== scope.size) {
        throw new Error(`Incomplete source-policy coverage: ${key}`);
      }
    } else {
      if (!item.reason) throw new Error(`Missing source-policy unavailability reason: ${key}`);
      const waiver = spec.policy.waivers.find(w => w.scope === `source-policy-unavailable:${item.rule}`);
      if (!waiver) throw new Error(`Source-policy unavailable (${key}): ${item.reason}; configure policy.sourcePolicyCommand`);
      waivers.add(waiver.id);
    }
    const ids = new Set<string>();
    for (const result of item.findings ?? []) {
      if (ids.has(result.id) || !covered.has(result.path)) throw new Error(`Invalid source-policy finding: ${key}`);
      ids.add(result.id);
      issues.push({
        id: `${item.profile}.${item.rule}.${result.id}`, severity: 'major', category: item.rule,
        rawId: result.id, sourceRef: result.sourceRef, filePath: result.path, line: result.line,
        paths: [result.path], obligations: [], message: `${result.path}${result.line ? `:${result.line}` : ''}: ${result.message}`,
      });
    }
  }
  if (expected.size) throw new Error(`Missing source-policy checks: ${[...expected].join(', ')}`);
  if (issues.length) throw new GateFailure(issues.map(issue => issue.message).join('\n'), issues);
  for (const id of waivers) waive(id);
  return `${analyzer}: ${checks.length} checks covering ${paths.length} files` +
    [...waivers].map(id => `; waived by ${id}`).join('');
}
