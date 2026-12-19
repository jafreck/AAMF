import { FlowExecutionError, loop, step, type PriorityWorkerPool } from '@cadre-dev/framework/flow';
import { issue, type Assignment, type Dispatch, type Gate, type Issue, type Plan, type Result, type Revision,
  type Role, type Source, type Unit, type Verification, type Verify } from '../contracts.ts';
import { applyWiring } from '../languages/scaffold.ts';
import { immutable, verificationProfile, type Spec } from '../spec.ts';
import { accept, type Effects } from '../state/accept.ts';
import { accepted, assign, assignmentBinding, begin, fail, feedback, frozen, object, packageEnd, packageStart, recordCandidate, unresolved,
  verifyEnd, verifyStart, type Attempt, type Decision, type Work } from '../state/facts.ts';
import { hash, write, type Writer } from '../state/schema.ts';
import { recordRequest } from '../state/unit-work.ts';
import { unitAssessment } from '../verification/index.ts';
import type { Git } from '../workspace/index.ts';
import { runGraph } from './graph.ts';
import { requirements } from './policy.ts';
import * as repairs from './repair-state.ts';

export { runGraph };
export interface Services {
  readonly git: Git;
  readonly writer: Writer;
  readonly spec: Spec;
  readonly dispatch: Dispatch;
  readonly verify: Verify;
  readonly source: Source;
  readonly baseline?: string;
  readonly pool: PriorityWorkerPool;
}

interface Brief {
  readonly architecture: string;
  readonly instructions: string;
  readonly sources: readonly string[];
  readonly obligations: readonly string[];
  readonly job?: string;
  readonly ranges?: Assignment['ranges'];
  readonly evidence?: string;
  readonly priority?: number;
}
export interface Change extends Work, Brief {
  base: Decision;
  role?: Role;
  author?: (cwd: string, signal: AbortSignal) => Promise<void>;
  authoredPaths?: readonly string[];
  unit?: Unit;
  effects: Effects;
  effectsFor?: (candidate: Revision) => Promise<Effects>;
  wiring?: Record<string, string>;
  certify?: readonly Unit[];
  protectedPaths?: readonly string[];
  findings?: readonly Issue[];
  onAudit?: (candidate: Revision, signal: AbortSignal, gates: Gate[], job: Attempt) => Promise<void | readonly Issue[]>;
  convergence?: boolean;
  stop?: () => boolean;
}

interface Candidate {
  job: Attempt;
  pure: Revision;
  wired: Revision;
  before: Revision;
  edits: repairs.Contribution[];
}
interface Verified extends Candidate { checks: Gate[] }
class RejectedEdit extends Error {}

export function seedFindings(writer: Writer, job: Attempt, findings: readonly Issue[]) {
  write(writer, db => repairs.seed(db, job, findings));
}

export async function invoke(s: Services, job: Attempt, brief: Brief, role: Role, target: Revision,
  cwd: string, signal: AbortSignal, scope: readonly string[], findings: readonly Issue[] = []) {
  signal.throwIfAborted();
  const assignment: Assignment = immutable({
    role, job: brief.job ?? role, ranges: brief.ranges, evidence: brief.evidence,
    ...assignmentBinding(s.writer.db, job, target.tree), attempt: job.number, source: s.source.fingerprint,
    target: target.tree, scope, obligations: brief.obligations, architecture: brief.architecture, contract: 'aamf/1',
    instructions: brief.instructions, context: brief.sources.length
      ? await s.source.context(brief.sources, brief.ranges) : s.source.overview,
    findings: structuredClone(findings),
  });
  const receipt = assign(s.writer, job, assignment, s.spec.agents.tokenBudget);
  if (role === 'resolver') packageStart(s.writer, job, receipt.id, target, findings);
  const response = await s.pool.run(brief.priority ?? 0, () =>
    s.dispatch(assignment, { cwd, sourceRoot: s.source.root, signal }, receipt.accounting), signal);
  signal.throwIfAborted();
  const output = receipt.complete(response);
  if (output.apiChangeRequest) {
    if (job.stage !== 3) throw new Error('API evolution outside unit migration');
    recordRequest(s.writer, job, output.apiChangeRequest);
  }
  return { id: receipt.id, output };
}

function contains(root: string, file: string) {
  return root === '.' || root === file || file.startsWith(`${root}/`);
}

function exact(expected: readonly string[], actual: readonly string[] | undefined) {
  return actual && expected.length === actual.length && new Set(actual).size === expected.length &&
    expected.every(name => actual.includes(name));
}

export function packages(findings: readonly Issue[], scope: readonly string[]) {
  const groups: repairs.Package[] = [];
  for (const input of findings) {
    const finding = issue.parse(input);
    if (finding.paths.some(path => !scope.some(root => contains(root, path)))) {
      throw new Error(`Unauthorized repair scope: ${finding.id}`);
    }
    const group = { paths: [...new Set(finding.paths)], findings: [finding] };
    // Existing groups are pairwise disjoint. A multi-path finding may bridge several of them.
    let position = groups.length;
    for (let i = groups.length - 1; i >= 0; i--) {
      const other = groups[i];
      if (group.paths.some(a => other.paths.some(b => contains(a, b) || contains(b, a)))) {
        groups.splice(i, 1);
        position = i;
        group.paths = [...new Set([...other.paths, ...group.paths])];
        group.findings.unshift(...other.findings);
      }
    }
    groups.splice(position, 0, group);
  }
  return groups;
}

async function gates(s: Services, change: Change, subject: Revision, cwd: string, scope: Verification['scope'],
  signal: AbortSignal, unit?: Unit) {
  const binding = change.plan && (scope === 'workspace' || scope === 'cold') ? frozen(s.writer.db) : undefined;
  if (binding && binding.id !== change.plan) throw new Error('Verification plan changed');
  const checks = await s.pool.run(change.priority ?? 0, () =>
    s.verify({ scope, unit, units: binding?.plan.units, cwd, signal, stage: change.stage, sourceRoot: s.source.root, baseline: s.baseline,
      tree: subject.tree, profile: verificationProfile(s.spec) }), signal);
  signal.throwIfAborted();
  if (!checks.length) throw new Error(`No ${scope} evidence`);
  return checks;
}

async function probe(s: Services, job: Attempt, change: Change, subject: Revision, kind: string, signal: AbortSignal) {
  await s.git.pin(subject);
  const id = write(s.writer, db => {
    object(db, subject);
    return repairs.startProbe(db, job.attempt, kind, subject, verificationProfile(s.spec));
  });
  const checks = await s.git.checkout(subject, cwd => gates(s, change, subject, cwd, 'workspace', signal));
  write(s.writer, db => repairs.endProbe(db, id, checks));
  return checks.filter(g => !g.passed);
}

async function author(s: Services, job: Attempt, change: Change, role: Role, base: Revision, paths: readonly string[],
  findings: readonly Issue[], signal: AbortSignal): Promise<repairs.Contribution> {
  return s.git.checkout(base, async cwd => {
    const { id, output } = await invoke(s, job, change, role, base, cwd, signal, paths, findings);
    if (output.scopeRequests?.length) {
      if (role !== 'resolver') throw new RejectedEdit('Scope requests require a repair assignment');
      write(s.writer, db => {
        for (const request of output.scopeRequests ?? []) {
          const approved = request.paths.every(file => file !== '.' && change.scope.some(root => contains(root, file))
            && !change.protectedPaths?.includes(file) && !Object.hasOwn(change.wiring ?? {}, file));
          repairs.grant(db, id, request.id, request.paths, request.reason, approved);
        }
      });
      throw new RejectedEdit(`Scope requested: ${output.summary}`);
    }
    const reproducer = role === 'e2e-tester' && output.status === 'failed' && output.findings.length > 0;
    if (!reproducer && (output.status !== 'pass' || output.findings.length)) throw new RejectedEdit(`Edit rejected: ${output.summary}`);
    const edited = await s.git.snapshot(cwd, base, paths, change.name);
    const changed = await s.git.changed(base, edited);
    if (!exact(changed, output.outputFiles)) throw new RejectedEdit('Declared outputFiles differ from the actual edit');
    if ((role === 'e2e-tester' || role === 'doc-writer') && changed.some(file => !paths.includes(file))) {
      throw new RejectedEdit('Finalization edit outside the assigned files');
    }
    if (changed.some(file => Object.hasOwn(change.wiring ?? {}, file))) throw new RejectedEdit('Edit to temporary wiring');
    if (reproducer) {
      if (!changed.length) throw new RejectedEdit('Missing end-to-end reproducer');
      const failures = await probe(s, job, change, edited, 'reproduction', signal);
      const observed = failures.flatMap(f => f.findings ?? []);
      if (output.findings.some(f => !observed.some(other => other.id === f.id && other.category === f.category))) {
        throw new RejectedEdit('End-to-end failure not independently reproduced');
      }
    }
    if (role === 'resolver') {
      if (changed.length && findings.some(f => !changed.some(file => f.paths.some(root => contains(root, file))))) {
        throw new RejectedEdit('Missing causal edit for assigned finding');
      }
      await s.git.pin(edited);
      signal.throwIfAborted();
      packageEnd(s.writer, id, edited);
    }
    return { assignment: id, revision: edited };
  });
}

async function compose(s: Services, change: Change, base: Revision, edits: repairs.Contribution[]) {
  let combined = base;
  for (const edit of edits) combined = await s.git.compose(base, edit.revision, combined, change.name);
  return combined;
}

async function repair(s: Services, job: Attempt, change: Change, base: Revision, findings: readonly Issue[], signal: AbortSignal) {
  const groups = packages(findings, change.scope);
  await s.git.pin(base);
  write(s.writer, db => {
    object(db, base);
    repairs.manifest(db, job, base, groups);
  });
  const edits = groups.map((_, i) => repairs.recovered(s.writer.db, job, i));
  const nodes = groups.flatMap((item, i) => edits[i] ? [] : [step<Services>({
    id: `package-${i}`, run: async ctx => {
      edits[i] = await author(s, job, { ...change, job: 'repair' }, 'resolver', base, item.paths, item.findings, ctx.signal);
    },
  })]);
  await runGraph('repair', nodes, s, signal, true);
  return edits.map(edit => {
    if (!edit) throw new Error('Missing repair contribution');
    return edit;
  });
}

async function wire(s: Services, pure: Revision, wiring: Record<string, string>) {
  return s.git.checkout(pure, async cwd => {
    await applyWiring(cwd, wiring);
    return s.git.snapshot(cwd, pure, Object.keys(wiring), 'temporary verification wiring');
  });
}

function pending(s: Services, job: Attempt) {
  return unresolved(s.writer.db, job.work).map(({ key, finding }) =>
    ({ key, finding: repairs.expanded(s.writer.db, key, finding) }));
}

function entry(file?: { mode: string; blob: string } | null) {
  return file ? `${file.mode} ${file.blob}` : null;
}

async function causes(s: Services, job: Attempt, attempt: number, subject: Revision) {
  const contributions = repairs.contributions(s.writer.db, attempt);
  if (!contributions.length) return [];
  const entries = await s.git.entries(subject);
  const issues = pending(s, job);
  const result = new Map<string, repairs.Cause & { base: Revision }>();
  const deltas = new Map<number, Awaited<ReturnType<Git['delta']>>>();
  for (const { key, assignment, base, edited } of contributions) {
    const finding = issues.find(row => row.key === key)?.finding;
    if (!finding) continue;
    const delta = deltas.get(assignment) ?? await s.git.delta(base, edited);
    deltas.set(assignment, delta);
    for (const { path, before } of delta) {
      const id = `${key}:${path}`;
      // Later repairs may refine the same file. Require a surviving diff from this occurrence's first preimage.
      if (result.has(id) || !finding.paths.some(root => contains(root, path))) continue;
      result.set(id, { key, assignment, base, path, before: entry(before), after: entry(entries.get(path)) });
    }
  }
  return [...result.values()].filter(c => c.before !== c.after);
}

async function edit(s: Services, change: Change, signal: AbortSignal): Promise<Candidate | undefined> {
  const job = begin(s.writer, change);
  const { db } = s.writer;
  const last = feedback(db, job.name, s.writer.generation, job.work);
  try {
    if (change.findings?.length) seedFindings(s.writer, job, change.findings);
    const prior = repairs.priorCandidate(db, job.work);
    let pure: Revision = prior?.revision ?? change.base;
    if (!prior) {
      for (const delta of change.deltas ?? []) pure = await s.git.compose(delta.from, delta.to, pure, change.name);
    }
    const before = pure;
    const covered = prior ? await causes(s, job, prior.attempt, pure) : [];
    const needed = pending(s, job).filter(row => !covered.some(c => c.key === row.key)).map(row => row.finding);
    const protectedFiles = new Set([...(change.protectedPaths ?? []), ...repairs.protectedPaths(db, job.work)]);
    const brief = { ...change, instructions: [change.instructions, last?.feedback].filter(Boolean).join('\n') };
    let edits: repairs.Contribution[] = [];
    if (needed.length) {
      if (needed.some(f => f.paths.some(path => protectedFiles.has(path)))) {
        throw new Error('Repair targets a protected end-to-end reproducer');
      }
      edits = await repair(s, job, brief, pure, needed, signal);
      if (edits.some(e => e.revision.tree === before.tree)) {
        fail(s.writer, job, 'No edit', [], true);
        return;
      }
      pure = await compose(s, change, pure, edits);
    } else if (!prior && change.author) {
      pure = await s.git.checkout(pure, async cwd => {
        await change.author!(cwd, signal);
        return s.git.snapshot(cwd, before, change.authoredPaths ?? change.scope, change.name);
      });
    } else if (!prior && change.role) {
      pure = (await author(s, job, brief, change.role, pure, change.authoredPaths ?? change.scope, [], signal)).revision;
      if (pure.tree === before.tree && change.role === 'implementer') {
        fail(s.writer, job, 'No edit', [], true);
        return;
      }
    }
    if (protectedFiles.size && (await s.git.changed(before, pure)).some(file => protectedFiles.has(file))) {
      throw new Error('Cannot replace a pinned end-to-end reproducer');
    }
    if (change.stream === 'head' && pure.commit !== change.base.commit && !prior?.resume) {
      pure = await s.git.compose(change.base, pure, change.base, change.name);
    }
    const wired = change.wiring && Object.keys(change.wiring).length ? await wire(s, pure, change.wiring) : pure;
    await s.git.pin(pure);
    if (wired !== pure) await s.git.pin(wired);
    const reproducer = change.role === 'e2e-tester' && !prior ? await s.git.changed(before, pure) : [];
    signal.throwIfAborted();
    write(s.writer, tx => repairs.attach(tx, job, prior?.attempt, edits));
    const reused = prior?.resume && !edits.length ? prior.attempt : undefined;
    recordCandidate(s.writer, job, pure, wired, reproducer, reused);
    const batch = reused ? repairs.resumeBatch(db, reused) : undefined;
    return { job, pure, wired, ...(batch ?? { before, edits }) };
  } catch (error) {
    signal.throwIfAborted();
    const reason = error instanceof FlowExecutionError ? error.cause : error;
    if (!(reason instanceof RejectedEdit)) throw error;
    if (repairs.active(db, job)) fail(s.writer, job, reason.message);
    return;
  }
}

async function isolate(s: Services, change: Change, candidate: Candidate, signal: AbortSignal) {
  const { before, edits, job } = candidate;
  const excluded: number[] = [];
  for (const edit of edits) {
    const failures = await probe(s, job, change, edit.revision, `isolated:${edit.assignment}`, signal);
    if (failures.length && failures.every(deterministic)) excluded.push(edit.assignment);
  }
  if (!excluded.length) return;
  const rebuilt = await compose(s, change, before, edits.filter(e => !excluded.includes(e.assignment)));
  const failures = await probe(s, job, change, rebuilt, 'rebuilt', signal);
  write(s.writer, db => repairs.rebuild(db, job.attempt, rebuilt, excluded));
  return failures;
}

function deterministic(gate: Gate) {
  return gate.exitCode === 1 || !!gate.findings?.length;
}

function diagnostics(failed: Gate[]) {
  return failed.map(g => `${g.name}: ${g.diagnostics}`).join('\n');
}

async function verify(s: Services, change: Change, candidate: Candidate, signal: AbortSignal) {
  const { job, pure, wired } = candidate;
  const kind = requirements(job.policy, pending(s, job).length > 0)?.scope;
  if (!kind) throw new Error('Unexpected administrative verification');
  const certify = (change.certify ?? []).filter(unit => unit.id !== change.unit?.id);
  if (kind !== 'cold') {
    const reused = write(s.writer, db => repairs.reuse(db, job, [kind, ...certify.map(unit => `unit:${unit.id}`)]));
    if (reused) return { ...candidate, checks: reused };
  }
  const evidence: Gate[] = [];
  async function check(cwd: string, name: string, scope: Verification['scope'], unit?: Unit) {
    const execution = verifyStart(s.writer, job, name, pure, wired, s.writer.profile, unit?.id);
    const checks = await gates(s, change, wired, cwd, scope, signal, unit);
    const assessment = scope === 'unit' ? unitAssessment(s.spec, {
      scope, stage: job.stage, unit, baseline: s.baseline, tree: wired.tree, profile: s.writer.profile,
    }, checks).status : undefined;
    verifyEnd(s.writer, execution, checks, undefined, assessment);
    const failed = checks.filter(g => !g.passed);
    if (!failed.length && assessment === 'blocked') throw new Error('Invalid unit evidence');
    evidence.push(...checks);
    if (!failed.length) return true;
    if (job.policy === 'parity' && candidate.edits.length > 1 && failed.every(deterministic)) {
      const rebuilt = await isolate(s, change, candidate, signal);
      if (rebuilt) {
        fail(s.writer, job, `Combined: ${diagnostics(failed)}\nRebuilt: ${diagnostics(rebuilt)}`);
        return false;
      }
    }
    const findings = failed.flatMap(g => (g.findings ?? []).map(f => ({ ...f, id: `gate-${hash([g.name, f.id])}` })));
    // Diagnostics are not authority. Only a task's own frozen local scope permits an opaque local retry.
    if (!findings.length && (job.policy === 'task' || job.policy === 'defer-audit') &&
        job.scope.length && !job.scope.includes('.')) {
      findings.push({ id: `local-${job.number}`, message: diagnostics(failed), paths: [...job.scope], obligations: [] });
    }
    fail(s.writer, job, diagnostics(failed), findings);
    return false;
  }
  // Each verification clones its own sandbox, so one pristine checkout serves every scope.
  return s.git.checkout(wired, async cwd => {
    if (!await check(cwd, kind, kind, change.unit)) return;
    for (const unit of certify) {
      if (!await check(cwd, `unit:${unit.id}`, 'unit', unit)) return;
    }
    return { ...candidate, checks: evidence };
  });
}

function checkAudit(output: Result, files: string[], obligations: readonly string[], causes: Record<string, string[]>) {
  const ids = Object.keys(causes);
  const citations = output.citations ?? [];
  if (output.status !== 'pass' || output.findings.length) return `Rejected: ${output.summary}`;
  if (!exact(files, output.checkedFiles)) return 'Missing or unexpected checked files';
  if (!exact(obligations, output.witnessed)) return 'Missing or unexpected witnesses';
  if (!exact(ids, output.confirmed ?? [])) return 'Unconfirmed or unassigned repairs';
  if (citations.some(c => !files.includes(c.path) || (!obligations.includes(c.id) && !ids.includes(c.id)))) {
    return 'Unassigned audit citation';
  }
  if (obligations.some(id => !citations.some(c => c.id === id))) return 'Missing obligation citation';
  if (ids.some(id => !citations.some(c => c.id === id && causes[id].includes(c.path)))) return 'Missing causal citation';
}

async function audit(s: Services, change: Change, candidate: Verified, signal: AbortSignal) {
  const { job, pure } = candidate;
  const remaining = pending(s, job);
  if (!requirements(job.policy, remaining.length > 0)?.audit) return candidate;
  const causal = (await causes(s, job, job.attempt, pure)).sort((a, b) => a.key - b.key);
  const paths = Object.fromEntries(remaining.map(({ key, finding }) =>
    [finding.id, causal.filter(c => c.key === key).map(c => c.path)]));
  if (Object.values(paths).some(list => !list.length)) {
    fail(s.writer, job, 'Missing causal diff for pending confirmation');
    return;
  }
  // This transaction is the durable hand-off. A restart reuses the exact pinned result, not the writer.
  if (remaining.length) write(s.writer, db => repairs.retain(db, job, causal, candidate.checks));
  const blockers = await change.onAudit?.(pure, signal, candidate.checks, job);
  if (blockers?.length) {
    fail(s.writer, job, 'Outstanding shard findings', blockers.map(f => ({ ...f, id: `verdict-${f.id}` })));
    return;
  }
  const files = new Map<string, string | null>();
  const inScope = (file: string) => change.scope.some(root => contains(root, file));
  for (const [path, item] of await s.git.entries(pure)) if (inScope(path)) files.set(path, entry(item));
  for (const path of await s.git.changed(change.base, pure)) if (inScope(path) && !files.has(path)) files.set(path, null);
  for (const cause of causal) files.set(cause.path, cause.after);
  const checkedFiles = [...files.keys()].sort();
  const deltas = causal.map(({ key, base, path, before, after }) => ({
    finding: remaining.find(row => row.key === key)!.finding.id, base: base.tree, path, before, after,
  }));
  const patches: string[] = [];
  for (const [commit, group] of Map.groupBy(causal, cause => cause.base.commit)) {
    const patch = await s.git.diff(group[0].base, pure, [...new Set(group.map(c => c.path))]);
    if (!patch) throw new Error(`Missing causal patch from ${commit}`);
    patches.push(patch);
  }
  const execution = verifyStart(s.writer, job, 'audit', pure, pure);
  write(s.writer, db => repairs.recordCoverage(db, execution, files));
  const started = performance.now();
  const { id, output } = await s.git.checkout(pure, async cwd => {
    const response = await invoke(s, job, {
      ...change, job: remaining.length ? 'confirmation' : 'audit',
      evidence: JSON.stringify({ checkedFiles, causes: paths, deltas, patches, context: change.evidence }),
    }, 'auditor', pure, cwd, signal, checkedFiles, remaining.map(row => row.finding));
    const after = await s.git.snapshot(cwd, pure, [], 'check read-only audit');
    if (after.tree !== pure.tree) throw new Error('Auditor modified subject');
    return response;
  });
  const reason = checkAudit(output, checkedFiles, change.obligations, paths);
  verifyEnd(s.writer, execution, [{ name: 'audit', passed: !reason, diagnostics: reason ?? output.summary,
    durationMs: performance.now() - started }], id);
  if (reason) {
    fail(s.writer, job, reason, output.findings.map(f => ({ ...f, id: `audit-${f.id}` })));
    return;
  }
  return candidate;
}

export async function decide(s: Services, change: Change, limit: number, signal: AbortSignal): Promise<Decision> {
  const { db, generation, session } = s.writer;
  const done = () => accepted(db, change.name);
  const exhausted = () => change.stop?.() ? 'policy stop' : repairs.limitReason(db, change.name, generation,
    change.convergence ? session : undefined, limit, change.stage === 3 ? s.spec.verification.maxAuditRounds : undefined,
    change.convergence && (change.policy === 'parity' || change.policy === 'verified') ? change.findings ?? [] : undefined);
  const needed = () => !done() && !exhausted();
  if (needed()) {
    await runGraph(change.name, [loop<Services>({
      id: 'attempt', maxIterations: limit, while: needed,
      do: [
        step({ id: 'edit', run: ctx => edit(s, change, ctx.signal) }),
        step({ id: 'verify', run: ctx => {
          const candidate = ctx.getStepOutput<Candidate>('edit');
          return candidate && verify(s, change, candidate, ctx.signal);
        } }),
        step({ id: 'audit', run: ctx => {
          const candidate = ctx.getStepOutput<Verified>('verify');
          return candidate && audit(s, change, candidate, ctx.signal);
        } }),
        step({ id: 'accept', run: async ctx => {
          const candidate = ctx.getStepOutput<Candidate>('audit');
          if (!candidate) return;
          const effects = await change.effectsFor?.(candidate.pure) ?? change.effects;
          const certify = effects.disposition === 'publish' && !effects.units?.length && candidate.pure.tree === change.base.tree;
          ctx.signal.throwIfAborted();
          return accept(s.writer, candidate.job, certify ? { ...effects, disposition: 'certify' } : effects);
        } }),
      ],
    })], s, signal);
  }
  const value = done();
  if (!value) {
    const reason = exhausted() ?? 'attempt limit';
    write(s.writer, tx => repairs.exhausted(tx, session, change.name, generation, reason));
    throw new Error(`${change.name} exhausted (${reason}): ${feedback(db, change.name, generation)?.feedback ?? 'no attempts'}`);
  }
  return value;
}

export function charter(plan: Plan): Brief {
  return {
    architecture: plan.architecture, obligations: plan.obligations.map(o => o.id), sources: [],
    instructions: JSON.stringify({ obligations: plan.obligations, contracts: plan.units.map(u => [u.id, u.contract]) }),
  };
}
