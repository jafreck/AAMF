import { FlowExecutionError, loop, planDag, step } from '@cadre-dev/framework/flow';
import { allowsSoftScope, inScope, isDeferredFinding, issue, ResponseCorrection, type AgentJobFor, type Attribution, type Gate, type Issue, type Plan, type RepairFinding,
  type OptionalStageInput, type Result, type Revision, type Role, type StageInput, type TestIdentity, type Unit, type Verification,
  type Verify } from '../contracts.ts';
import { overlap } from '../knowledge/plan.ts';
import { isLockfile, isManifestOrLockfile, isTestPath, language } from '../languages/index.ts';
import { applyWiring } from '../languages/wiring.ts';
import { confirmationFindings } from '../policy/confirmation.ts';
import { auditGateEvidence, causalEvidence, repairEvidence } from '../policy/context.ts';
import { verificationProfile } from '../spec.ts';
import { combinedGateObservation, gateDiagnostics, gateObservation, gateRepairs } from '../policy/repair.ts';
import { accept, type Effects } from '../state/accept.ts';
import { bindAuditProof, bindShardAudit, gateFingerprint } from '../state/audits.ts';
import { accepted, frozen, object, tip, type Decision } from '../state/identity.ts';
import { resolveGateConfirmations, packageEnd, retainReproducer, unresolved, type GateCheckSet } from '../state/repair.ts';
import { hash, write, type Writer } from '../state/schema.ts';
import { readPriorSpillovers, recordSpillovers, type ScopeSpillover } from '../state/spillovers.ts';
import type { Statements } from '../state/transaction.ts';
import { verifyEnd, verifyStart } from '../state/verification.ts';
import { begin, fail, lastFailure, recordCandidate, rejectEdit, type Attempt, type Work } from '../state/work.ts';
import { unitAssessment } from '../verification/index.ts';
import { PreimageConflictError, type Git, type MergeConflict } from '../workspace/index.ts';
import type { ExecutionStage } from '../policy/observations.ts';
import type { Source } from '../contracts.ts';
import type { Brief } from '../contracts.ts';
import type { Spec } from '../spec.ts';
import { runGraph } from './graph.ts';
import { launchStageAgent, stageBrief, type InvocationServices } from './invocation.ts';
import { requirements } from './policy.ts';
import * as repairs from './repair-state.ts';
import { validateCitationLines } from '../verification/citations.ts';

export interface Services extends InvocationServices {
  readonly git: Git;
  readonly verify: Verify;
  readonly format?: (cwd: string, paths: readonly string[], signal: AbortSignal) => Promise<void>;
  readonly reconcile?: (cwd: string, changedPaths: readonly string[], signal: AbortSignal) => Promise<readonly string[]>;
  readonly validatePlan?: (spec: Spec, source: Source, plan: Plan) => Plan;
  readonly baseline?: string;
  readonly onStage?: (stage: ExecutionStage) => void;
}

export type { RetryBudget } from './repair-state.ts';
export type { ScopeSpillover } from '../state/spillovers.ts';

export const isWiringPath = (file: string) => file === '.aamf-wiring' || file.startsWith('.aamf-wiring/');

export class SpilloverExpandedError extends Error {
  readonly revision: Revision;
  readonly units: readonly string[];
  readonly spillovers: readonly ScopeSpillover[];
  constructor(revision: Revision, units: readonly string[], spillovers: readonly ScopeSpillover[]) {
    super(`Spillover expanded affected units: ${units.join(', ')}`);
    this.name = 'SpilloverExpandedError';
    this.revision = revision;
    this.units = units;
    this.spillovers = spillovers;
  }
}

export function affectedSpilloverUnits(
  db: Statements,
  design: Plan | undefined,
  paths: readonly string[],
  excludeUnitId?: string,
): Unit[] {
  if (!design?.units.length || !paths.length) return [];
  const dag = planDag({ nodes: design.units });
  const affected = new Set<string>();
  for (const unit of design.units) {
    if (unit.root === '.' && design.units.length > 1) continue;
    if (unit.id === excludeUnitId) continue;
    if (!paths.some(file => inScope([unit.root], file))) continue;
    if (!tip(db, `unit:${unit.id}`)) continue;
    affected.add(unit.id);
    for (const child of dag.nodes.get(unit.id)!.downstreamIds) {
      if (child !== excludeUnitId && tip(db, `unit:${child}`)) affected.add(child);
    }
  }
  return design.units.filter(unit => affected.has(unit.id));
}

function unitContainsPath(plan: Plan, unit: Unit, file: string) {
  if (unit.root === '.' && plan.units.length > 1) return false;
  return inScope([unit.root], file);
}

function recordSpillover(
  role: Role,
  assigned: readonly string[],
  changed: readonly string[],
): ScopeSpillover | undefined {
  if (!allowsSoftScope(role, false)) return;
  const paths = changed.filter(file => !inScope(assigned, file));
  if (!paths.length) return;
  return { role, assigned: [...assigned], paths };
}

function filterSpillovers(items: readonly ScopeSpillover[], excluded: ReadonlySet<string>): ScopeSpillover[] {
  if (!excluded.size) return [...items];
  return items
    .map(item => ({ ...item, paths: item.paths.filter(file => !excluded.has(file)) }))
    .filter(item => item.paths.length > 0);
}

export type Change<R extends Role = Role> = Work & Omit<Brief, 'job'> & OptionalStageInput<R> & {
  base: Decision;
  design: Plan;
  author?: (cwd: string, signal: AbortSignal) => Promise<void>;
  authoredPaths?: readonly string[];
  unit?: Unit;
  effects: Effects;
  effectsFor?: (
    candidate: Revision,
    reconciledPaths: readonly string[],
    meta: { attempt: number; wired: Revision },
  ) => Promise<Effects>;
  reconcile?: boolean;
  rejectMergeConflict?: (path: string) => boolean;
  wiring?: Record<string, string>;
  certify?: readonly Unit[];
  protectedPaths?: readonly string[];
  initialSpillovers?: readonly ScopeSpillover[];
  spilloverSeed?: Revision;
  findings?: readonly RepairFinding[];
  auditScope?: readonly string[];
  onAudit?: (candidate: Revision, signal: AbortSignal, gates: Gate[], job: Attempt) => Promise<void | readonly RepairFinding[]>;
  stop?: () => boolean;
  parallelRepairs?: boolean;
};

interface Candidate {
  job: Attempt;
  pure: Revision;
  wired: Revision;
  before: Revision;
  edits: repairs.Contribution[];
  reconciledPaths: readonly string[];
  spillovers: ScopeSpillover[];
  affectedUnits: Unit[];
}
interface Verified extends Candidate { checks: Gate[]; checkSets: GateCheckSet[] }
class RejectedEdit extends Error {}
class RejectedResponse extends Error {
  readonly assignment?: number;
  readonly revision?: Revision;
  constructor(reason: string, assignment?: number, revision?: Revision) {
    super(reason);
    this.assignment = assignment;
    this.revision = revision;
  }
}

export function seedFindings(writer: Writer, job: Attempt, findings: readonly RepairFinding[], aliases?: readonly string[]) {
  write(writer, db => repairs.seed(db, job, findings, aliases));
}

function parseScopedFindings(findings: readonly Issue[], scope: readonly string[]): Issue[] {
  return findings.map(input => {
    const finding = issue.parse(input);
    if (finding.paths.some(path => !inScope(scope, path))) {
      throw new Error(`Unauthorized repair scope: ${finding.id}`);
    }
    return finding;
  });
}

function groupFindings(findings: readonly Issue[], scope: readonly string[]): repairs.Package[] {
  const groups: repairs.Package[] = [];
  for (const finding of parseScopedFindings(findings, scope)) {
    const group = { paths: [...new Set(finding.paths)], findings: [finding] };
    let position = groups.length;
    for (let i = groups.length - 1; i >= 0; i--) {
      const other = groups[i];
      const sameGroup = finding.repairGroup !== undefined
        && other.findings.some(item => item.repairGroup === finding.repairGroup);
      if (sameGroup || group.paths.some(path => other.paths.some(root => overlap(path, root)))) {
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

export function packages(findings: readonly Issue[], scope: readonly string[]) {
  return groupFindings(findings, scope);
}

function repairPackages(
  findings: readonly Issue[],
  scope: readonly string[],
  parallel: boolean,
  maxPackages?: number,
): repairs.Package[] {
  const distinctGroups = new Set(findings.flatMap(finding => finding.repairGroup ? [finding.repairGroup] : []));
  if ((!parallel && distinctGroups.size < 2) || (maxPackages !== undefined && maxPackages <= 1)) {
    const validated = parseScopedFindings(findings, scope);
    if (!validated.length) return [];
    return [{ paths: [...new Set(validated.flatMap(finding => finding.paths))], findings: validated }];
  }
  const groups = groupFindings(findings, scope);
  if (maxPackages === undefined || groups.length <= maxPackages) return groups;
  const overflow = groups.splice(maxPackages);
  for (const extra of overflow) {
    const target = groups.reduce((min, group) => group.findings.length < min.findings.length ? group : min);
    target.paths = [...new Set([...target.paths, ...extra.paths])];
    target.findings.push(...extra.findings);
  }
  return groups;
}

function scopedFindings(findings: readonly RepairFinding[], scope: readonly string[]): RepairFinding[] {
  return findings.flatMap(finding => {
    const paths = finding.paths.filter(path => inScope(scope, path));
    return paths.length ? [{ ...finding, paths }] : [];
  });
}

function localFinding(job: Attempt, paths: readonly string[], message: string, subject?: string,
  diagnostics?: string): RepairFinding {
  return { id: `local-${job.number}`, rawId: `local-${job.number}`, message, paths: [...paths], obligations: [],
    ...(subject === undefined ? {} : { evidence: { subject, diagnostics: diagnostics ?? message } }) };
}

type GateRequest = Pick<Verification, 'cwd' | 'scope' | 'signal' | 'unit' | 'tree'> & { job: Attempt };

async function gates(s: Services, change: Change, { job, tree, cwd, scope, signal, unit }: GateRequest) {
  const binding = change.plan && (scope === 'workspace' || scope === 'cold') ? frozen(s.writer.db) : undefined;
  if (binding && binding.id !== change.plan) throw new Error('Verification plan changed');
  const requiredTests = job.stage === 5 ? repairs.protectedTests(s.writer.db, job) : undefined;
  const units = binding?.plan.units ?? (scope === 'scaffold' ? change.design.units : undefined);
  const checks = await s.pool.run(change.priority ?? 0, () =>
    s.verify({ scope, unit, units, cwd, signal, stage: change.stage, sourceRoot: s.source.root, baseline: s.baseline,
      tree, requiredTests, profile: verificationProfile(s.spec) }), signal);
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
  const checks = await s.git.checkout(subject, cwd => gates(s, change, { job, tree: subject.tree, cwd, scope: 'workspace', signal }));
  write(s.writer, db => repairs.endProbe(db, id, checks));
  return checks.filter(g => !g.passed);
}

interface EditRequest {
  job: Attempt;
  change: Change;
  agent: StageInput;
  base: Revision;
  paths: readonly string[];
  findings: readonly Issue[];
  signal: AbortSignal;
}

function ownsProductionPath(s: Services, plan: Plan, finding: Issue, path: string) {
  if (isTestPath(s.spec, path)) return false;
  return plan.units.some(unit => unit.tasks.some(task =>
    inScope(task.paths, path) && task.obligations.some(id => finding.obligations.includes(id))));
}

function evaluateScopeRequests(s: Services, { job, change, agent: { role }, findings }: EditRequest, assignment: number, output: Result) {
  if (role !== 'resolver') throw new RejectedEdit('Scope requests require a repair assignment');
  const protectedFiles = repairs.protectedPaths(s.writer.db, job.work).concat(change.protectedPaths ?? []);
  write(s.writer, db => {
    for (const request of output.scopeRequests ?? []) {
      const finding = findings.find(finding => finding.id === request.id);
      const approved = !!finding && request.paths.every(file => file !== '.' && inScope(change.scope, file)
        && (!finding.test || ownsProductionPath(s, change.design, finding, file))
        && !protectedFiles.some(path => overlap(path, file)) && !Object.hasOwn(change.wiring ?? {}, file));
      repairs.grant(db, assignment, request.id, request.paths, request.reason, approved);
    }
  });
  throw new RejectedEdit(`Scope requested: ${output.summary}`);
}

function feedbackList(values: string[]) {
  return values.toSorted().join(', ') || 'none';
}

function testLabel({ path, name }: TestIdentity) {
  return `${JSON.stringify(name)} in ${JSON.stringify(path)}`;
}

function attributionError(failure: Extract<Attribution, { kind: 'unattributable' }>): string {
  switch (failure.reason) {
    case 'non-assertion': return 'Non-assertion failure: assert production crashes and fix hook or load failures';
    case 'duplicate-name': return `Duplicate test name ${feedbackList([testLabel(failure.test)])}`;
    case 'no-identities': return 'Runner reported no failing test identities';
    case 'invalid-report': return 'Invalid test report: expected complete, consistent assertion evidence';
  }
}

function reproducedAssertions(failures: Gate[], changed: string[]) {
  if (!failures.length) throw new RejectedEdit('No gate failed during end-to-end reproduction');
  if (failures.length > 1) throw new RejectedEdit(`Multiple gates failed: ${feedbackList(failures.map(gate => gate.name))}`);
  const [gate] = failures;
  const { attribution } = gate;
  if (attribution?.kind === 'unattributable') throw new RejectedEdit(attributionError(attribution));
  if (!attribution?.tests.length) throw new RejectedEdit(`No failing test identities from gate ${feedbackList([gate.name])}`);
  const outside = attribution.tests.filter(test => !changed.includes(test.path));
  if (outside.length) throw new RejectedEdit(`Failing tests outside the edited files: ${feedbackList(outside.map(testLabel))}`);
  return { gate, tests: attribution.tests };
}

function matchAssertions(findings: Issue[], observed: TestIdentity[]) {
  const missing = new Map<string, TestIdentity>();
  for (const test of observed) {
    const key = hash(test);
    if (missing.has(key)) throw new RejectedEdit(`Duplicate test name ${feedbackList([testLabel(test)])}`);
    missing.set(key, test);
  }
  const unexpected: string[] = [];
  const reported = findings.map(({ id, test }) => {
    if (!test) throw new RejectedEdit(`Missing test identity on finding ${feedbackList([id])}`);
    const key = hash(test);
    if (!missing.delete(key)) unexpected.push(testLabel(test));
    return { key, test };
  });
  if (missing.size || unexpected.length) {
    const absent = feedbackList([...missing.values()].map(testLabel));
    throw new RejectedEdit(`Reported tests differ from failures. Missing: ${absent}; unexpected: ${feedbackList(unexpected)}`);
  }
  return reported;
}

function reproducedFindings(s: Services, edit: { revision: Revision; protectedPaths: string[] }, findings: Issue[], failures: Gate[]): RepairFinding[] {
  const { revision, protectedPaths: changed } = edit;
  const { gate, tests } = reproducedAssertions(failures, changed);
  const reported = matchAssertions(findings, tests);
  const observation = gateObservation(gate, revision.tree);
  const { plan } = frozen(s.writer.db);
  return findings.map((finding, index) => {
    const authorized = finding.paths.every(path => ownsProductionPath(s, plan, finding, path) && !changed.some(file => overlap(path, file)));
    if (!authorized) throw new RejectedEdit('Invalid repair grant for protected end-to-end reproducer');
    const { key, test } = reported[index];
    return { ...finding, rawId: finding.id, id: `test-${key}`, evidence: { ...observation, tests: [test] } };
  });
}

type Authored = { kind: 'edit'; contribution: repairs.Contribution; spillover?: ScopeSpillover } | { kind: 'reproducer' };

function validateEdits(s: Services, { job, change, agent: { role }, paths, findings }: EditRequest, _output: Result, changed: string[]) {
  if (role === 'finalizer' && changed.some(file => !paths.includes(file))) {
    throw new RejectedEdit('Finalization edit outside the assigned files');
  }
  const protectedFiles = repairs.protectedPaths(s.writer.db, job.work).concat(change.protectedPaths ?? []);
  if (changed.some(file => protectedFiles.some(path => overlap(path, file)))) {
    throw new RejectedEdit('Edit to protected path');
  }
  if (changed.some(file => isWiringPath(file) || Object.hasOwn(change.wiring ?? {}, file))) {
    throw new RejectedEdit('Edit to temporary wiring');
  }
  if (findings.some(finding => finding.test) && changed.some(file => isTestPath(s.spec, file))) {
    throw new RejectedEdit('End-to-end repair must edit production files only');
  }
  if (!allowsSoftScope(role, false) && changed.some(file => !inScope(paths, file))) {
    throw new RejectedEdit('Edit outside assigned scope');
  }
  if (changed.length && findings.some(finding => !changed.some(file => inScope(finding.paths, file)))) {
    throw new RejectedEdit('Missing causal edit for assigned finding');
  }
}

async function author(s: Services, request: EditRequest): Promise<Authored> {
  const { job, change, agent, base, paths, findings, signal } = request;
  const { role } = agent;
  return s.git.checkout(base, async cwd => {
    const { id, output } = await launchStageAgent(s, {
      job, ...stageBrief(agent, change), target: base, cwd, signal, scope: paths,
      ownedPaths: role === 'resolver' ? paths : change.authoredPaths ?? paths, findings,
    });
    const reproducer = role === 'finalizer' && agent.job === 'test' && output.status === 'failed' && output.findings.length > 0;
    const snapshotScope = allowsSoftScope(role, false) ? ['.'] : paths;
    const edited = await s.git.snapshot(cwd, base, snapshotScope, change.name);
    const changed = await s.git.changed(base, edited);
    try {
      if (output.scopeRequests?.length) evaluateScopeRequests(s, request, id, output);
      if (!reproducer && (output.status !== 'pass' || output.findings.length)) throw new RejectedEdit(`Edit rejected: ${output.summary}`);
      validateEdits(s, request, output, changed);
      if (reproducer) {
        if (!changed.length) throw new RejectedEdit('Missing end-to-end reproducer');
        const failures = await probe(s, job, change, edited, 'reproduction', signal);
        const edit = { revision: edited, protectedPaths: changed };
        retainReproducer(s.writer, job, edit, reproducedFindings(s, edit, output.findings, failures));
        return { kind: 'reproducer' };
      }
    } catch (error) {
      if (!(error instanceof RejectedEdit)) throw error;
      if (changed.length) await s.git.pin(edited);
      throw new RejectedResponse(error.message, id, changed.length ? edited : undefined);
    }
    if (role === 'resolver') {
      await s.git.pin(edited);
      signal.throwIfAborted();
      packageEnd(s.writer, id, edited);
    }
    return {
      kind: 'edit',
      contribution: { assignment: id, revision: edited },
      spillover: recordSpillover(role, paths, changed),
    };
  });
}

function observations(rows: ReturnType<typeof unresolved>): unknown[] {
  const evidence = new Set(rows.flatMap(row => row.evidence ? [row.evidence] : []));
  return [...evidence].map(text => JSON.parse(text));
}

async function compose(s: Services, change: Change, base: Revision, edits: repairs.Contribution[]) {
  let combined = base;
  for (const edit of edits) {
    if (edits.length > 1) {
      const merged = await s.git.merge(base, edit.revision, combined, change.name);
      if (merged.conflicts.length) {
        throw new RejectedResponse(
          `Parallel repair conflict in ${merged.conflicts.map(conflict => conflict.path).join(', ')}`,
          edit.assignment,
          edit.revision,
        );
      }
      combined = merged.revision;
    } else {
      combined = await s.git.compose(base, edit.revision, combined, change.name);
    }
  }
  return combined;
}

async function repair(s: Services, job: Attempt, change: Change, base: Revision, findings: readonly Issue[], signal: AbortSignal) {
  const protectedPaths = repairs.protectedPaths(s.writer.db, job.work).concat(change.protectedPaths ?? []);
  const groups = repairPackages(findings, change.scope, change.parallelRepairs ?? true, s.spec.verification.maxParallelRepairs);
  await s.git.pin(base);
  write(s.writer, db => {
    object(db, base);
    repairs.manifest(db, job, base, groups);
  });
  const edits = groups.map((_, i) => repairs.recovered(s.writer.db, job, i));
  const wasRecovered = edits.map(Boolean);
  const spillovers: ScopeSpillover[] = [];
  const pendingEvidence = unresolved(s.writer.db, job.work);
  const prior = change.stage === 5 ? accepted(s.writer.db, 'skeleton') : change.base;
  const failures: { label: string; error: RejectedResponse }[] = [];
  const nodes = groups.flatMap((group, i) => edits[i] ? [] : [step<Services>({
    id: `package-${i}`, run: async ctx => {
      try {
        const ids = new Set(group.findings.map(finding => finding.id));
        const relevant = pendingEvidence.filter(row => ids.has(row.finding.id));
        const patch = prior && await s.git.diff(prior, base, group.paths.includes('.') ? undefined : group.paths);
        const evidence = repairEvidence(base.tree, patch, observations(relevant), protectedPaths);
        const authored = await author(s, {
          job, change: { ...change, evidence }, agent: { role: 'resolver', job: 'repair' }, base,
          paths: group.paths, findings: group.findings, signal: ctx.signal,
        });
        if (authored.kind === 'edit') {
          edits[i] = authored.contribution;
          if (authored.spillover) spillovers.push(authored.spillover);
        }
      } catch (error) {
        if (!(error instanceof RejectedResponse)) throw error;
        failures.push({ label: group.paths.join(', '), error });
      }
    },
  })]);
  await runGraph('repair', nodes, s, signal, true);
  if (failures.length) {
    if (failures.length === 1) throw failures[0].error;
    throw new RejectedResponse(failures.map(f => `[${f.label}] ${f.error.message}`).join('\n'));
  }
  const contributions = edits.map(edit => {
    if (!edit) throw new Error('Missing repair contribution');
    return edit;
  });
  for (const [i, group] of groups.entries()) {
    if (!wasRecovered[i]) continue;
    const changed = await s.git.changed(base, contributions[i].revision);
    const spillover = recordSpillover('resolver', group.paths, changed);
    if (spillover) spillovers.push(spillover);
  }
  return { edits: contributions, spillovers };
}

async function wire(s: Services, pure: Revision, wiring: Record<string, string>) {
  return s.git.checkout(pure, async cwd => {
    await applyWiring(cwd, wiring);
    return s.git.snapshot(cwd, pure, Object.keys(wiring), 'temporary verification wiring');
  });
}

function pending(s: Services, job: Attempt) {
  return unresolved(s.writer.db, job.work).map(({ key, finding, evidence, gateNames }) =>
    ({ key, evidence, gateNames, finding: repairs.expanded(s.writer.db, key, finding) }));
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
      if (result.has(id) || !inScope(finding.paths, path)) continue;
      result.set(id, { key, assignment, base, path, before: entry(before), after: entry(entries.get(path)) });
    }
  }
  return [...result.values()].filter(c => c.before !== c.after);
}

async function formatCandidate(s: Services, change: Change, pure: Revision,
  protectedFiles: ReadonlySet<string>, repairing: boolean, spilloverPaths: ReadonlySet<string>,
  signal: AbortSignal): Promise<Revision> {
  if (!s.format) return pure;
  const scope = requirements(change.policy, false)?.scope;
  if (scope !== 'unit' && scope !== 'workspace' && scope !== 'cold') return pure;
  const pack = language(s.spec, s.spec.target.language);
  const baseScope = change.policy === 'unit' || repairing ? change.scope : change.authoredPaths ?? change.scope;
  const allowed = (await s.git.changed(change.base, pure)).filter(file =>
    pack.extensions.some(ext => file.endsWith(ext))
    && (inScope(baseScope, file) || spilloverPaths.has(file))
    && !Object.hasOwn(change.wiring ?? {}, file)
    && ![...protectedFiles].some(path => overlap(path, file)));
  if (!allowed.length) return pure;
  return s.git.checkout(pure, async cwd => {
    await s.format!(cwd, allowed, signal);
    signal.throwIfAborted();
    return s.git.snapshot(cwd, pure, allowed, `format ${change.name}`);
  });
}

async function reconcileCandidate(
  s: Services,
  change: Change,
  pure: Revision,
  signal: AbortSignal,
): Promise<{ revision: Revision; paths: readonly string[] }> {
  if (!change.reconcile || !s.reconcile) return { revision: pure, paths: [] };
  const changed = await s.git.changed(change.base, pure);
  if (!changed.length) return { revision: pure, paths: [] };
  return s.git.checkout(pure, async cwd => {
    const updated = await s.reconcile!(cwd, changed, signal);
    signal.throwIfAborted();
    if (!updated.length) return { revision: pure, paths: [] };
    return { revision: await s.git.snapshot(cwd, pure, updated, `reconcile ${change.name}`), paths: updated };
  });
}

async function edit(s: Services, change: Change, signal: AbortSignal): Promise<Candidate | undefined> {
  const job = begin(s.writer, change);
  const { db } = s.writer;
  try {
    if (change.findings?.length) seedFindings(s.writer, job, change.findings);
    const prior = repairs.priorCandidate(db, job.work);
    let pure: Revision = prior?.revision ?? change.base;
    if (!prior) {
      if (change.spilloverSeed) {
        pure = change.spilloverSeed;
      } else {
        const mergeConflicts: MergeConflict[] = [];
        for (const delta of change.deltas ?? []) {
          if (change.reconcile) {
            const merged = await s.git.merge(delta.from, delta.to, pure, change.name);
            pure = merged.revision;
            mergeConflicts.push(...merged.conflicts);
          } else {
            pure = await s.git.compose(delta.from, delta.to, pure, change.name);
          }
        }
        if (mergeConflicts.length) {
          const rejected = mergeConflicts
            .filter(conflict => !inScope(change.scope, conflict.path) || change.rejectMergeConflict?.(conflict.path))
            .map(conflict => conflict.path);
          if (rejected.length) throw new PreimageConflictError([...new Set(rejected)]);
          seedFindings(s.writer, job, mergeConflicts.map((conflict, index) => ({
            id: `merge-conflict-${index + 1}`,
            rawId: `merge-conflict-${index + 1}`,
            message: `Merge conflict in ${conflict.path}: ${conflict.reason}`,
            paths: [conflict.path],
            obligations: [],
            evidence: { subject: pure.tree, diagnostics: conflict.markers ?? conflict.reason },
          })));
        }
      }
    }
    const before = pure;
    const covered = prior ? await causes(s, job, prior.attempt, pure) : [];
    const needed = pending(s, job).filter(row => !covered.some(c => c.key === row.key)).map(row => row.finding);
    const protectedFiles = new Set([...(change.protectedPaths ?? []), ...repairs.protectedPaths(db, job.work)]);
    let edits: repairs.Contribution[] = [];
    const spillovers: ScopeSpillover[] = [
      ...(change.initialSpillovers ?? []),
      ...(prior ? readPriorSpillovers(db, prior.attempt) : []),
    ];
    if (needed.length) {
      if (needed.some(f => f.paths.some(path => [...protectedFiles].some(file => overlap(path, file))))) {
        fail(s.writer, job, 'Repair targets a protected end-to-end reproducer');
        return;
      }
      const repaired = await repair(s, job, change, pure, needed, signal);
      edits = repaired.edits;
      spillovers.push(...repaired.spillovers);
      if (edits.some(e => e.revision.tree === before.tree)) {
        fail(s.writer, job, 'No edit', [], 'no-edit');
        return;
      }
      pure = await compose(s, change, pure, edits);
    } else if (!prior || (!prior.resume && change.role && (change.job === 'scaffold' || change.role === 'finalizer'))) {
      if (!prior && change.author) {
        pure = await s.git.checkout(pure, async cwd => {
          await change.author!(cwd, signal);
          return s.git.snapshot(cwd, before, change.authoredPaths ?? change.scope, change.name);
        });
      }
      if (change.role) {
        const seedBase = pure;
        const authored = await author(s, {
          job, change, agent: change, base: seedBase, paths: change.authoredPaths ?? change.scope, findings: [], signal,
        });
        if (authored.kind === 'reproducer') return;
        pure = authored.contribution.revision;
        if (authored.spillover) spillovers.push(authored.spillover);
        if (protectedFiles.size && (await s.git.changed(seedBase, pure)).some(file => [...protectedFiles].some(path => overlap(path, file)))) {
          fail(s.writer, job, 'Cannot modify protected files');
          return;
        }
        if (pure.tree === seedBase.tree && change.role === 'implementer' && change.job !== 'integrate' && change.job !== 'scaffold') {
          fail(s.writer, job, 'No edit', [], 'no-edit');
          return;
        }
      }
    }
    if (prior && !edits.length && !spillovers.length && change.role && allowsSoftScope(change.role, false)) {
      const spillover = recordSpillover(change.role, change.authoredPaths ?? change.scope, await s.git.changed(before, pure));
      if (spillover) spillovers.push(spillover);
    }
    if (protectedFiles.size && !change.author && (await s.git.changed(before, pure)).some(file => [...protectedFiles].some(path => overlap(path, file)))) {
      fail(s.writer, job, 'Cannot replace a pinned end-to-end reproducer');
      return;
    }
    if (change.stream === 'head' && pure.commit !== change.base.commit && !prior?.resume) {
      pure = await s.git.compose(change.base, pure, change.base, change.name);
    }
    const reused = prior?.resume && !edits.length ? prior.attempt : undefined;
    let reconciledPaths: readonly string[] = [];
    const pack = language(s.spec, s.spec.target.language);
    if (reused === undefined) {
      const reconciled = await reconcileCandidate(s, change, pure, signal);
      pure = reconciled.revision;
      reconciledPaths = reconciled.paths;
      const excluded = new Set(reconciledPaths);
      const preliminarySpillovers = filterSpillovers(spillovers, excluded);
      const preliminaryPaths = new Set(preliminarySpillovers.flatMap(entry => entry.paths));
      pure = await formatCandidate(s, change, pure, protectedFiles, edits.length > 0, preliminaryPaths, signal);
    }
    const excluded = new Set(reconciledPaths);
    const filteredSpillovers = filterSpillovers(spillovers, excluded)
      .map(item => ({
        ...item,
        paths: item.paths.filter(file => !(change.reconcile && s.reconcile && isLockfile(pack, file))),
      }))
      .filter(item => item.paths.length > 0);
    const spilloverPaths = [...new Set(filteredSpillovers.flatMap(entry => entry.paths))];
    const affectedUnits = affectedSpilloverUnits(db, change.design, spilloverPaths, change.unit?.id);
    const wired = change.wiring && Object.keys(change.wiring).length ? await wire(s, pure, change.wiring) : pure;
    await s.git.pin(pure);
    if (wired !== pure) await s.git.pin(wired);
    signal.throwIfAborted();
    write(s.writer, tx => repairs.attach(tx, job, prior?.attempt, edits));
    recordCandidate(s.writer, job, pure, wired, [], reused);
    recordSpillovers(s.writer, job.attempt, filteredSpillovers, affectedUnits.map(unit => unit.id));
    const batch = reused ? repairs.resumeBatch(db, reused) : undefined;
    return {
      job, pure, wired, reconciledPaths, spillovers: filteredSpillovers, affectedUnits,
      ...(batch ?? { before, edits }),
    };
  } catch (error) {
    signal.throwIfAborted();
    const reason = error instanceof FlowExecutionError ? error.cause : error;
    if (!(reason instanceof RejectedResponse)) throw error;
    if (repairs.active(db, job)) {
      if (reason.assignment !== undefined) rejectEdit(s.writer, job, reason.assignment, reason.message, reason.revision);
      else fail(s.writer, job, reason.message);
    }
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

function gateFindings(job: Attempt, failed: Gate[], subject: string, recurring: boolean): RepairFinding[] {
  if (recurring) return [];
  const repairs = gateRepairs(failed, subject);
  const findings: RepairFinding[] = scopedFindings(repairs.findings
    .map(finding => ({ ...finding, evidence: repairs.observation(finding.id) })), job.scope);
  if (findings.length || !job.scope.length) return findings;
  const local = job.policy === 'task' || job.policy === 'unit';
  const routable = !job.scope.includes('.') && failed.some(gate => gate.name !== 'verification'
    && (!gate.name.startsWith('oracle-') || gate.exitCode === 1));
  if (!local && !routable) return findings;
  return [{
    ...localFinding(job, job.scope, 'Local verification failed', subject, gateDiagnostics(failed)),
    evidence: combinedGateObservation(failed, subject),
  }];
}

async function shouldVerifyTask(s: Services, change: Change, pure: Revision, unresolvedRows: ReturnType<typeof pending>) {
  if (unresolvedRows.some(row => row.gateNames !== undefined)) return true;
  const pack = language(s.spec, s.spec.target.language);
  const changed = await s.git.changed(change.base, pure);
  return changed.some(file => isManifestOrLockfile(pack, file));
}

async function verify(s: Services, change: Change, candidate: Candidate, signal: AbortSignal): Promise<Verified | undefined> {
  const { job, pure, wired, spillovers, affectedUnits, reconciledPaths } = candidate;
  const unresolvedRows = pending(s, job);
  const kind = requirements(job.policy, unresolvedRows.length > 0)?.scope;
  if (!kind) throw new Error('Unexpected administrative verification');
  const existingIds = new Set((change.certify ?? []).map(unit => unit.id));
  const extraUnits = affectedUnits.filter(unit => unit.id !== change.unit?.id && !existingIds.has(unit.id));
  const certify = [
    ...(change.certify ?? []),
    ...extraUnits,
  ].filter(unit => unit.id !== change.unit?.id);
  const pack = language(s.spec, s.spec.target.language);
  const spilloverPaths = [...new Set(spillovers.flatMap(entry => entry.paths))];
  const rootSpillovers = change.stream === 'head' && change.policy === 'unit'
    ? spilloverPaths.filter(file =>
      !change.design.units.some(unit => unitContainsPath(change.design, unit, file))
      && !reconciledPaths.includes(file)
      && !(change.reconcile && s.reconcile && isLockfile(pack, file)))
    : [];
  const needsWorkspace = rootSpillovers.length > 0 && kind !== 'workspace' && kind !== 'cold';
  if (kind === 'task' && !certify.length && !needsWorkspace && !await shouldVerifyTask(s, change, pure, unresolvedRows)) {
    const execution = verifyStart(s.writer, job, kind, pure, wired, s.writer.profile, change.unit?.id);
    const checks: Gate[] = [
      { name: 'manifest-policy', passed: true, skipped: true, diagnostics: 'Skipped: no manifest or lockfile modified', durationMs: 0 },
    ];
    verifyEnd(s.writer, execution, checks);
    return { ...candidate, checks, checkSets: [{ id: execution, gates: new Set() }] };
  }
  if (kind !== 'cold') {
    const requiredKinds = [
      kind,
      ...certify.map(unit => `unit:${unit.id}`),
      ...(needsWorkspace ? ['workspace'] : []),
    ];
    const reused = write(s.writer, db => repairs.reuse(db, job, requiredKinds));
    if (reused) return { ...candidate, checks: reused, checkSets: [{ id: 0, gates: new Set(reused.filter(gate => gate.passed && !gate.skipped).map(gate => gate.name)) }] };
  }
  const completedChecks: Gate[] = [];
  const checkSets: GateCheckSet[] = [];
  async function check(cwd: string, name: string, scope: Verification['scope'], unit?: Unit) {
    const execution = verifyStart(s.writer, job, name, pure, wired, s.writer.profile, unit?.id);
    const checks = await gates(s, change, { job, tree: wired.tree, cwd, scope, signal, unit });
    const assessment = scope === 'unit' ? unitAssessment(s.spec, {
      scope, stage: job.stage, unit, baseline: s.baseline, tree: wired.tree, profile: s.writer.profile,
    }, checks).status : undefined;
    verifyEnd(s.writer, execution, checks, undefined, assessment);
    const failed = checks.filter(g => !g.passed);
    completedChecks.push(...checks);
    checkSets.push({ id: execution, gates: new Set(checks.filter(g => g.passed && !g.skipped).map(g => g.name)) });
    if (!failed.length) {
      if (assessment === 'blocked') throw new Error('Invalid unit evidence');
      return true;
    }
    const recurring = write(s.writer, db => repairs.reopenAssertions(db, job.attempt, failed));
    const isolateBatch = !recurring && job.policy === 'parity' && candidate.edits.length > 1 && failed.every(deterministic);
    const rebuilt = isolateBatch && await isolate(s, change, candidate, signal);
    if (rebuilt) fail(s.writer, job, `Combined: ${gateDiagnostics(failed)}\nRebuilt: ${gateDiagnostics(rebuilt)}`);
    else fail(s.writer, job, gateDiagnostics(failed), gateFindings(job, failed, wired.tree, recurring));
    return false;
  }
  // Each verification clones its own sandbox, so one pristine checkout serves every scope.
  return s.git.checkout(wired, async cwd => {
    if (!await check(cwd, kind, kind, change.unit)) return;
    for (const unit of certify) {
      if (!await check(cwd, `unit:${unit.id}`, 'unit', unit)) return;
    }
    if (needsWorkspace && !await check(cwd, 'workspace', 'workspace')) return;
    if (change.stream === 'head' && change.policy === 'unit') {
      const unbound = extraUnits.filter(unit => !job.dependencies.includes(`unit:${unit.id}`));
      if (unbound.length) {
        const ids = unbound.map(unit => unit.id);
        fail(s.writer, job, `Spillover expanded affected units: ${ids.join(', ')}`);
        throw new SpilloverExpandedError(pure, ids, spillovers);
      }
    }
    return { ...candidate, checks: completedChecks, checkSets };
  });
}

type CausalEdit = repairs.Cause & { base: Revision };

async function auditFiles(git: Git, change: Change, pure: Revision, causal: CausalEdit[]) {
  const scope = change.auditScope ?? change.scope;
  const files = new Map<string, string | null>();
  for (const [path, file] of await git.entries(pure)) {
    if (inScope(scope, path)) files.set(path, entry(file));
  }
  for (const path of await git.changed(change.base, pure)) {
    if (inScope(scope, path) && !files.has(path)) files.set(path, null);
  }
  for (const cause of causal) files.set(cause.path, cause.after);
  return files;
}

async function confirmationEvidence(git: Git, pure: Revision, causal: CausalEdit[],
  remaining: ReturnType<typeof pending>, checks: readonly Gate[]) {
  const findingIds = new Map(remaining.map(({ key, finding }) => [key, finding.id]));
  const deltas = causal.map(({ key, base, path, before, after }) => ({
    finding: findingIds.get(key), base: base.tree, path, before, after,
  }));
  const patches: string[] = [];
  for (const [commit, group] of Map.groupBy(causal, cause => cause.base.commit)) {
    const patch = await git.diff(group[0].base, pure, [...new Set(group.map(edit => edit.path))]);
    if (!patch) throw new Error(`Missing causal patch from ${commit}`);
    patches.push(patch);
  }
  return causalEvidence(pure.tree, deltas, patches, observations(remaining), checks);
}

function reuseIndependentAudit(s: Services, change: Change, candidate: Verified, execution: number, files: Map<string, string | null>) {
  const { job, pure, wired, checks } = candidate;
  if (requirements(job.policy, false)?.settle && bindShardAudit(s.writer, job, execution)) {
    verifyEnd(s.writer, execution, [{ name: 'shard-audit', passed: true, diagnostics: '', durationMs: 0 }]);
    return true;
  }
  const assignment = bindAuditProof(s.writer, job, execution, hash({
    tree: pure.tree, actual: wired.tree, files: [...files], checks: gateFingerprint(checks),
    unit: change.unit, selection: change.selection,
    policy: s.spec.policy, source: s.source.fingerprint,
  }));
  if (!assignment) return false;
  verifyEnd(s.writer, execution, [{ name: 'audit', passed: true, diagnostics: '', durationMs: 0 }], assignment);
  return true;
}

async function audit(s: Services, change: Change, candidate: Verified, signal: AbortSignal) {
  const { job, pure } = candidate;
  const remaining = pending(s, job);
  const confirmByAudit = remaining.length > 0
    && resolveGateConfirmations(job.policy, remaining, candidate.checkSets) === undefined;
  if (!requirements(job.policy, confirmByAudit)?.audit) return candidate;
  const causal = (await causes(s, job, job.attempt, pure)).sort((a, b) => a.key - b.key);
  const findings = confirmByAudit ? confirmationFindings(remaining, causal) : [];
  if (confirmByAudit && findings.some(finding => !finding.paths.length)) {
    fail(s.writer, job, 'Missing causal diff for pending confirmation');
    return;
  }
  // This transaction is the durable hand-off. A restart reuses the exact pinned result, not the writer.
  if (confirmByAudit) write(s.writer, db => repairs.retain(db, job, causal, candidate.checks));
  const blockers = await change.onAudit?.(pure, signal, candidate.checks, job);
  if (blockers?.length) {
    fail(s.writer, job, 'Outstanding shard findings', blockers.map(f => ({ ...f, id: `verdict-${f.id}` })));
    return;
  }
  const files = await auditFiles(s.git, change, pure, confirmByAudit ? causal : []);
  const execution = verifyStart(s.writer, job, 'audit', pure, pure);
  write(s.writer, db => repairs.recordCoverage(db, execution, files));
  if (!confirmByAudit && reuseIndependentAudit(s, change, candidate, execution, files)) return candidate;
  const brief: Brief & { job: 'confirmation' | 'audit' } = confirmByAudit
    ? { ...change, job: 'confirmation', evidence: await confirmationEvidence(s.git, pure, causal, remaining, candidate.checks) }
    : { ...change, job: 'audit', evidence: auditGateEvidence(pure.tree, candidate.checks) };
  const started = performance.now();
  try {
    const { id, output } = await s.git.checkout(pure, async cwd => {
      const response = await launchStageAgent(s, {
        job, brief, role: 'auditor', target: pure, cwd, signal, scope: [...files.keys()].sort(),
        findings, validate: output => validateCitationLines(cwd, output),
      });
      const after = await s.git.snapshot(cwd, pure, [], 'check read-only audit');
      if (after.tree !== pure.tree) throw new Error('Auditor modified subject');
      return response;
    });
    const deferred = output.findings.filter(finding => isDeferredFinding(finding, job.stage));
    const actionable = output.findings.filter(finding => !isDeferredFinding(finding, job.stage));
    const passed = output.status === 'pass' && !actionable.length;
    const deferredNote = deferred.length ? ` (deferred: ${deferred.map(f => `${f.id}->stage${f.deferredToStage}`).join(', ')})` : '';
    const diagnostics = `${passed ? output.summary : `Rejected: ${output.summary}`}${deferredNote}`;
    verifyEnd(s.writer, execution, [{ name: 'audit', passed, diagnostics, durationMs: performance.now() - started }], id);
    if (passed) return candidate;
    const reported = actionable.map(finding => ({ ...finding, rawId: finding.id, id: `audit-${finding.id}` }));
    const scoped = scopedFindings(reported, change.scope);
    const failures = reported.length && !scoped.length && change.scope.length
      ? [localFinding(job, change.scope, `Audit findings outside the assigned scope: ${output.summary}`,
        pure.tree, reported.map(finding => `${finding.id}: ${finding.message}`).join('\n'))]
      : scoped;
    fail(s.writer, job, diagnostics, failures);
  } catch (error) {
    if (!(error instanceof ResponseCorrection)) throw error;
    verifyEnd(s.writer, execution, [{ name: 'audit', passed: false, diagnostics: error.message, durationMs: performance.now() - started }]);
    fail(s.writer, job, error.message);
  }
}

export interface ProposalRequest<T> {
  work: Work;
  budget: repairs.RetryBudget;
  base: Revision;
  label: string;
  brief: Brief<AgentJobFor<'planner'>> & { job: AgentJobFor<'planner'> };
  validate: (output: Result) => void;
  settle: (job: Attempt, output: Result, signal: AbortSignal) => Promise<{ ok: true; value: T } | { ok: false; error: string }>;
  done?: () => T | undefined;
  errorMessage: (lastError: string | undefined) => string;
}

export async function propose<T>(s: Services, request: ProposalRequest<T>, signal: AbortSignal): Promise<T> {
  const { writer } = s;
  const { db, generation, session } = writer;
  const { work, budget, base, label } = request;
  let value = request.done?.();
  const exhausted = () => repairs.limitReason(db, work.name, generation, session, budget);
  const needed = () => value === undefined && !exhausted();
  if (needed()) await runGraph(label, [loop<Services>({
    id: 'proposal', while: needed, maxIterations: budget.maxAttempts, do: [step({
      id: 'planner', run: async ctx => {
        const job = begin(writer, work);
        const outcome = await s.git.checkout(base, async cwd => {
          const checkReadOnly = async () => {
            const after = await s.git.snapshot(cwd, base, [], `check read-only ${label}`);
            if (after.tree !== base.tree) throw new Error('Planner modified the target');
          };
          try {
            const response = await launchStageAgent(s, {
              job, brief: request.brief, role: 'planner', target: base, cwd, signal: ctx.signal, scope: [],
              validate: request.validate,
            });
            await checkReadOnly();
            return response;
          } catch (error) {
            if (!(error instanceof ResponseCorrection)) throw error;
            await checkReadOnly();
            return { error: error.message };
          }
        });
        ctx.signal.throwIfAborted();
        if ('error' in outcome) {
          fail(writer, job, outcome.error);
          return;
        }
        const settled = await request.settle(job, outcome.output, ctx.signal);
        if (!settled.ok) {
          fail(writer, job, settled.error);
          return;
        }
        value = settled.value;
      },
    })],
  })], s, signal);
  if (value === undefined) {
    const reason = exhausted() ?? 'attempt limit';
    write(writer, tx => repairs.exhausted(tx, session, work.name, generation, reason));
    throw new Error(request.errorMessage(lastFailure(db, work.name, generation)));
  }
  return value;
}

export async function decide(s: Services, change: Change, budget: repairs.RetryBudget, signal: AbortSignal): Promise<Decision> {
  const { db, generation, session } = s.writer;
  const done = () => accepted(db, change.name);
  const exhausted = () => change.stop?.() ? 'policy stop' : repairs.limitReason(db, change.name, generation,
    session, budget, change.findings);
  const needed = () => !done() && !exhausted();
  if (needed()) {
    await runGraph(change.name, [loop<Services>({
      id: 'attempt', maxIterations: budget.maxAttempts, while: needed,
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
          const effects = await change.effectsFor?.(candidate.pure, candidate.reconciledPaths, {
            attempt: candidate.job.attempt,
            wired: candidate.wired,
          }) ?? change.effects;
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
    throw new Error(`${change.name} exhausted (${reason}): ${lastFailure(db, change.name, generation) ?? 'no attempts'}`);
  }
  return value;
}
