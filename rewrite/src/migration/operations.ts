import { lstatSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { defineFlow, FlowExecutionError, FlowRunner, loop, step, type FlowNode, type PriorityWorkerPool } from '@cadre-dev/framework/flow';
import { z } from 'zod';
import type { Assignment, Dispatch, Issue, Plan, Revision, Role, Source, Unit, Verification, Verify } from '../contracts.ts';
import { immutable, type Spec } from '../spec.ts';
import type { Git } from '../workspace/index.ts';
import { accept, type Effects } from '../state/accept.ts';
import { accepted, assign, begin, fail, failures, feedback, packageEnd, packageStart, recordCandidate, unresolved, verifyEnd, verifyStart,
  type Attempt, type Decision, type Work } from '../state/facts.ts';
import { integer, type Writer } from '../state/schema.ts';
import { requirements } from './policy.ts';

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

export async function runGraph(name: string, nodes: FlowNode<Services>[], s: Services, signal: AbortSignal, concurrent = false) {
  const result = await new FlowRunner<Services>().run(defineFlow(name, nodes), s, {
    signal, concurrentNodes: concurrent, concurrency: s.spec.agents.concurrency,
  });
  if (result.status !== 'completed') throw result.error ?? new Error(`${name}: ${result.status}`);
}

interface Brief {
  readonly architecture: string;
  readonly instructions: string;
  readonly sources: readonly string[];
  readonly obligations: readonly string[];
}
export interface Change extends Work, Brief {
  base: Decision;
  role?: Role;
  authoredPaths?: readonly string[];
  unit?: Unit;
  effects: Effects;
  wiring?: Record<string, string>;
  certify?: readonly Unit[];
  protectedPaths?: readonly string[];
}

interface Candidate {
  job: Attempt;
  pure: Revision;
  wired: Revision;
}

class RejectedEdit extends Error {}

export async function invoke(s: Services, job: Attempt, brief: Brief, role: Role, target: Revision,
  cwd: string, signal: AbortSignal, scope: readonly string[], findings: readonly Issue[] = []) {
  const assignment: Assignment = immutable({
    role, workId: job.work, attempt: job.number, source: s.source.fingerprint, plan: job.plan ?? null,
    target: target.tree, scope, obligations: brief.obligations, architecture: brief.architecture, contract: 'aamf/1',
    instructions: brief.instructions, context: brief.sources.length ? await s.source.context(brief.sources) : s.source.overview,
    findings: structuredClone(findings),
  });
  const receipt = assign(s.writer, job, assignment, s.spec.agents.tokenBudget);
  if (role === 'resolver') packageStart(s.writer, job, receipt.id, target, findings);
  const output = await s.pool.run(0, () => s.dispatch(assignment, { cwd, sourceRoot: s.source.root, signal }, receipt.accounting), signal);
  return { id: receipt.id, output: receipt.complete(output) };
}

function contains(root: string, file: string) {
  return root === '.' || root === file || file.startsWith(`${root}/`);
}

function packages(findings: readonly Issue[], scope: readonly string[]) {
  const groups: { paths: string[]; findings: Issue[] }[] = [];
  for (const finding of findings) {
    const paths = finding.paths.filter(file => scope.some(root => contains(root, file)));
    if (paths.length !== finding.paths.length) throw new Error(`Unauthorized repair scope: ${finding.id}`);
    const group = { paths, findings: [finding] };
    for (let i = groups.length - 1; i >= 0; i--) {
      const other = groups[i];
      if (paths.some(a => other.paths.some(b => contains(a, b) || contains(b, a)))) {
        groups.splice(i, 1);
        group.paths.push(...other.paths);
        group.findings.push(...other.findings);
      }
    }
    groups.push(group);
  }
  return groups;
}

async function author(s: Services, job: Attempt, change: Change, role: Role, base: Revision, paths: readonly string[],
  findings: readonly Issue[], signal: AbortSignal) {
  return s.git.checkout(base, async cwd => {
    const { id, output } = await invoke(s, job, change, role, base, cwd, signal, paths, findings);
    if (output.status !== 'pass' || output.findings.length) throw new RejectedEdit(`Edit rejected: ${output.summary}`);
    const edited = await s.git.snapshot(cwd, base, paths, change.name);
    if (role === 'resolver') {
      await s.git.pin(edited);
      packageEnd(s.writer, id, edited);
    }
    return edited;
  });
}

async function repair(s: Services, job: Attempt, change: Change, base: Revision, findings: readonly Issue[], signal: AbortSignal) {
  const items = packages(findings, change.scope);
  const nodes = items.map((item, i) => step<Services>({
    id: `package-${i}`,
    run: ctx => author(s, job, change, 'resolver', base, item.paths, item.findings, ctx.signal),
  }));
  const run = await new FlowRunner<Services>().run(defineFlow('repair', nodes), s, {
    signal, concurrentNodes: true, concurrency: s.spec.verification.stage4ParallelWidth,
  });
  if (run.status !== 'completed') throw run.error ?? new Error(`Repair ${run.status}`);
  let combined = base;
  for (const node of nodes) {
    const edit = z.object({ tree: z.string(), commit: z.string() }).parse(run.outputs[node.id]);
    if (edit.tree === base.tree) return base;
    combined = await s.git.compose(base, edit, combined, change.name);
  }
  return combined;
}

async function wire(s: Services, pure: Revision, wiring: Record<string, string>) {
  return s.git.checkout(pure, async cwd => {
    for (const [path, content] of Object.entries(wiring)) {
      let dir = cwd;
      for (const component of path.split('/').slice(0, -1)) {
        dir = join(dir, component);
        if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Wiring through symlink');
      }
      const dest = join(cwd, path);
      if (lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Wiring over symlink');
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, content);
    }
    return s.git.snapshot(cwd, pure, Object.keys(wiring), 'temporary verification wiring');
  });
}

async function edit(s: Services, change: Change, signal: AbortSignal): Promise<Candidate | undefined> {
  const job = begin(s.writer, change);
  const last = feedback(s.writer.db, job.name, s.writer.generation);
  try {
    let pure: Revision = last?.candidate ?? change.base;
    if (!last?.candidate) {
      for (const delta of change.deltas ?? []) pure = await s.git.compose(delta.from, delta.to, pure, change.name);
    }
    const before = pure;
    if (last?.findings.length) {
      pure = await repair(s, job, change, pure, last.findings, signal);
    } else if (change.role) {
      pure = await author(s, job, { ...change, instructions: [change.instructions, last?.feedback].filter(Boolean).join('\n') },
        change.role, pure, change.authoredPaths ?? change.scope, [], signal);
    }
    const protectedFiles = new Set(change.protectedPaths);
    for (const row of s.writer.db.prepare('SELECT path FROM protected_paths WHERE work=?').all(job.work)) {
      protectedFiles.add(z.string().parse(row.path));
    }
    if (protectedFiles.size && (await s.git.changed(before, pure)).some(file => protectedFiles.has(file))) {
      throw new Error('Cannot replace a pinned end-to-end reproducer');
    }
    if (change.stream === 'head' && pure.commit !== change.base.commit) {
      pure = await s.git.compose(change.base, pure, change.base, change.name);
    }
    const wired = change.wiring && Object.keys(change.wiring).length ? await wire(s, pure, change.wiring) : pure;
    await s.git.pin(pure);
    if (wired !== pure) await s.git.pin(wired);
    const reproducer = change.role === 'e2e-tester' && !protectedFiles.size ? await s.git.changed(before, pure) : [];
    recordCandidate(s.writer, job, pure, wired, reproducer);
    if (pure.tree === before.tree && (last?.findings.length || change.role === 'implementer' || change.authoredPaths)) {
      fail(s.writer, job, 'No edit', last?.findings, true);
      return;
    }
    return { job, pure, wired };
  } catch (error) {
    signal.throwIfAborted();
    fail(s.writer, job, String(error), last?.findings);
    if (error instanceof RejectedEdit || (error instanceof FlowExecutionError && error.cause instanceof RejectedEdit)) return;
    throw error;
  }
}

function rejection(s: Services, candidate: Candidate, reason: string, findings: Issue[] = []) {
  const { job } = candidate;
  fail(s.writer, job, reason, findings.length ? findings : [{
    id: `failure-${job.attempt}`, message: reason, paths: [...job.scope], obligations: [],
  }]);
}

async function verify(s: Services, change: Change, candidate: Candidate, signal: AbortSignal) {
  const { job, pure, wired } = candidate;
  const kind = requirements(job.policy, job.number > 1)?.scope;
  if (!kind) throw new Error('Unexpected administrative verification');
  async function check(name: string, scope: Verification['scope'], unit?: Unit) {
    const execution = verifyStart(s.writer, job, name, pure, wired);
    const gates = await s.pool.run(0, () => s.git.checkout(wired, cwd =>
      s.verify({ scope, unit, cwd, signal, stage: job.stage, sourceRoot: s.source.root, baseline: s.baseline })), signal);
    verifyEnd(s.writer, execution, gates);
    if (!gates.length) throw new Error(`No ${name} evidence`);
    const failed = gates.filter(g => !g.passed);
    if (failed.length) {
      rejection(s, candidate, failed.map(g => `${g.name}: ${g.diagnostics}`).join('\n'));
      return false;
    }
    return true;
  }
  if (!await check(kind, kind, change.unit)) return;
  for (const unit of change.certify ?? []) {
    if (unit.id !== change.unit?.id && !await check(`unit:${unit.id}`, 'unit', unit)) return;
  }
  return candidate;
}

async function audit(s: Services, change: Change, candidate: Candidate, signal: AbortSignal) {
  const { job, pure } = candidate;
  const findings = unresolved(s.writer.db, job.work).map(row => row.finding);
  if (!requirements(job.policy, findings.length > 0)?.audit) return candidate;
  const execution = verifyStart(s.writer, job, 'audit', pure, pure);
  const started = performance.now();
  const { id, output } = await s.git.checkout(pure, async cwd => {
    const response = await invoke(s, job, change, 'auditor', pure, cwd, signal, [], findings);
    const after = await s.git.snapshot(cwd, pure, [], 'check read-only audit');
    if (after.tree !== pure.tree) throw new Error('Auditor modified subject');
    return response;
  });
  const missing = change.obligations.filter(key => !output.witnessed.includes(key));
  const unconfirmed = findings.filter(f => !output.confirmed?.includes(f.id));
  const passed = output.status === 'pass' && !output.findings.length && !missing.length && !unconfirmed.length;
  const diagnostics = [
    missing.length ? `Missing witnesses: ${missing.join(', ')}` : '',
    unconfirmed.length ? `Unconfirmed: ${unconfirmed.map(f => f.id).join(', ')}` : '',
    output.summary,
  ].filter(Boolean).join('. ');
  verifyEnd(s.writer, execution, [{ name: 'audit', passed, diagnostics, durationMs: performance.now() - started }], id);
  if (!passed) {
    rejection(s, candidate, diagnostics, output.findings.length ? output.findings : unconfirmed);
    return;
  }
  return candidate;
}

export async function decide(s: Services, change: Change, limit: number, signal: AbortSignal): Promise<Decision> {
  const { db, generation } = s.writer;
  const done = () => accepted(db, change.name);
  const remaining = () => failures(db, change.name, generation) < limit && integer(db, `SELECT count(*) n
    FROM work w JOIN attempts t ON t.work=w.id JOIN verifications v ON v.attempt=t.id JOIN gates g ON g.verification=v.id
    WHERE w.name=? AND w.generation=? AND t.outcome='failed' AND v.kind='audit' AND g.passed=0`,
    change.name, generation) < s.spec.verification.maxAuditRounds;
  if (!done() && remaining()) {
    await runGraph(change.name, [loop<Services>({
      id: 'attempt', maxIterations: limit, while: () => !done() && remaining(),
      do: [
        step({ id: 'edit', run: ctx => edit(s, change, ctx.signal) }),
        step({ id: 'verify', run: ctx => {
          const candidate = ctx.getStepOutput<Candidate>('edit');
          return candidate && verify(s, change, candidate, ctx.signal);
        } }),
        step({ id: 'audit', run: ctx => {
          const candidate = ctx.getStepOutput<Candidate>('verify');
          return candidate && audit(s, change, candidate, ctx.signal);
        } }),
        step({ id: 'accept', run: ctx => {
          ctx.signal.throwIfAborted();
          const candidate = ctx.getStepOutput<Candidate>('audit');
          if (!candidate) return;
          const certify = change.effects.disposition === 'publish' && !change.effects.units?.length &&
            candidate.pure.tree === change.base.tree;
          return accept(s.writer, candidate.job, certify ? { ...change.effects, disposition: 'certify' } : change.effects);
        } }),
      ],
    })], s, signal);
  }
  const value = done();
  if (!value) throw new Error(`${change.name} exhausted: ${feedback(db, change.name, generation)?.feedback}`);
  return value;
}

export function charter(plan: Plan): Brief {
  return {
    architecture: plan.architecture, obligations: plan.obligations.map(o => o.id), sources: [],
    instructions: JSON.stringify({ obligations: plan.obligations, contracts: plan.units.map(u => [u.id, u.contract]) }),
  };
}
