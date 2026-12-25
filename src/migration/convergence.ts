import { createHash } from 'node:crypto';
import { loop, step, type FlowNode } from '@cadre-dev/framework/flow';
import { validateCitationLines } from '../verification/citations.ts';
import { blockingFinding, inScope, ResponseCorrection, type Gate, type Issue, type ParityChange, type Plan,
  type RepairFinding, type Result, type RetiredSourceReview, type Revision, type Unit } from '../contracts.ts';
import { readBoundFile } from '../knowledge/index.ts';
import { isTestPath } from '../languages/index.ts';
import { gateRepairs } from '../policy/repair.ts';
import { parityEvidence, workspaceEvidence } from '../policy/context.ts';
import { verificationProfile } from '../spec.ts';
import { accept, workspaceChecks } from '../state/accept.ts';
import { gateFingerprint } from '../state/audits.ts';
import { accepted, frozen, required, type Decision } from '../state/identity.ts';
import { packageEnd } from '../state/repair.ts';
import { hash } from '../state/schema.ts';
import { verifyEnd, verifyStart } from '../state/verification.ts';
import { begin, fail, recordCandidate, rejectEdit, type Attempt } from '../state/work.ts';
import { blobId, type Entry } from '../workspace/index.ts';
import { admission, blocked, conclude, currentChecks, exhausted, expandedRepairs, failuresInSession, outcomes, pending,
  provisionalUnits, published, recordGrants, recordResolution, recordReview, recordSettlements, recoverResolution, resolved,
  reuseMatchingShardReview, review, round, rounds,
  type Batch } from '../state/rounds.ts';
import { settle, type Debt, type Verdict } from '../verification/index.ts';
import { baselineScenarios } from '../verification/oracle.ts';
import { launchStageAgent } from './invocation.ts';
import { runGraph } from './graph.ts';
import { decide, packages, seedFindings, type Services } from './operations.ts';
import { protectedPaths as storedProtectedPaths, protectedTests } from './repair-state.ts';

function failures(gates: readonly Gate[]) {
  return gates.filter(g => !g.passed).map(g => ({
    gate: g.name, exit: g.exitCode ?? null,
    findings: (g.findings ?? []).map(f => f.id).sort(),
  })).sort((a, b) => a.gate.localeCompare(b.gate));
}

async function check(s: Services, job: Attempt, subject: Revision, cwd: string, scope: 'workspace' | 'cold', signal: AbortSignal) {
  const verification = verifyStart(s.writer, job, scope, subject, subject);
  const { units } = frozen(s.writer.db).plan;
  const gates = await s.pool.run(0, () => s.verify({
    scope, stage: 4, units, cwd, signal, tree: subject.tree, profile: verificationProfile(s.spec),
    sourceRoot: s.source.root, baseline: s.baseline,
  }), signal);
  verifyEnd(s.writer, verification, gates);
  if (!gates.length) throw new Error(`Missing ${scope} evidence`);
  return { gates, verification };
}

async function inspectWorkspace(s: Services, signal: AbortSignal) {
  const { db } = s.writer;
  const { plan, id } = frozen(db);
  const base = required(db);
  const job = begin(s.writer, {
    stage: 4, name: 'oracle', stream: 'head', base, plan: id, policy: 'oracle', scope: ['.'],
    dependencies: plan.units.map(u => `unit:${u.id}`),
  });
  const roundId = round(s.writer, 'oracle', base, base, job.attempt, ['workspace', 'cold']);
  recordCandidate(s.writer, job, base, base);
  const passed = await s.git.checkout(base, async cwd => {
    for (const scope of ['workspace', 'cold'] as const) {
      const { gates, verification } = await check(s, job, base, cwd, scope, signal);
      if (gates.every(g => g.passed)) continue;
      const scoped = gates.some(gate => !gate.passed && (gate.findings?.length
        || gate.name !== 'verification' && (!gate.name.startsWith('oracle-') || gate.exitCode === 1)));
      const signature = hash(failures(gates));
      blocked(s.writer, roundId, verification, signature, scoped);
      const reason = gates.filter(g => !g.passed).map(g => `${g.name}: ${g.diagnostics}`).join('\n');
      fail(s.writer, job, reason);
      if (!scoped) exhausted(s.writer, 'oracle', `No authorized repair paths: ${reason}`);
      return false;
    }
    return true;
  });
  if (!passed) return;
  signal.throwIfAborted();
  accept(s.writer, job, { disposition: 'certify', boundary: 'oracle' });
}

function stalled(s: Services) {
  const rows = outcomes(s.writer);
  const preceding = rows.slice(1);
  if (preceding.length >= 2 && preceding.slice(0, 2).every(r => r.conclusion === 'stalled')) return 'two rounds without progress';
  if (preceding.length >= 4 && preceding.slice(0, 4).every(r => r.signature === rows[0].signature)) {
    return 'four unchanged failures after edits';
  }
}

async function resolvePackage(s: Services, batch: Batch, group: ReturnType<typeof packages>[number] & { index: number },
  repairs: ReturnType<typeof gateRepairs>, signal: AbortSignal) {
  const { db } = s.writer;
  const { id, plan } = frozen(db);
  const { index, findings, paths } = group;
  const name = `resolver:${batch.id}:${index}`;
  const { base } = batch;
  if (resolved(s.writer, batch, index) !== undefined || recoverResolution(s.writer, batch, index, name)) return;
  const job = begin(s.writer, {
    stage: 4, name, stream: `private:${name}`, base, plan: id, policy: 'progress', scope: paths, dependencies: [],
  });
  const ids = findings.map(finding => finding.id);
  seedFindings(s.writer, job, findings, ids);
  await s.git.checkout(base, async cwd => {
    const gates = [...new Set(ids.map(repairs.observation))];
    const patch = await s.git.diff(requiredScaffold(s), base, paths);
    const response = await launchStageAgent(s, {
      job, role: 'resolver', target: base, cwd, signal, scope: paths, ownedPaths: paths, findings,
      brief: { design: plan, job: 'workspace', contextScope: { kind: 'workspace' },
        evidence: workspaceEvidence(base.tree, gates, patch) },
    });
    const { output, id: assignment } = response;
    if (output.scopeRequests?.length) recordGrants(s.writer, assignment, paths, repairs.findings, output.scopeRequests);
    const edited = await s.git.snapshot(cwd, base, paths, name);
    const files = await s.git.changed(base, edited);
    const rejected = output.status !== 'pass' || output.findings.length || output.apiChangeRequest
      || output.replanRequest || output.scopeRequests?.length;
    const outside = files.some(file => !inScope(paths, file));
    await s.git.pin(edited);
    if (rejected || outside) {
      const reason = rejected ? `Rejected resolver: ${output.summary}` : 'Resolver edit outside assigned scope';
      rejectEdit(s.writer, job, assignment, reason, files.length ? edited : undefined);
    } else packageEnd(s.writer, assignment, edited);
    recordResolution(s.writer, batch, index, assignment, job.attempt);
  });
}

function admits(previous: Gate[], next: Gate[]) {
  const failing = failures(previous);
  const observed = new Set(previous.map(gate => gate.name));
  return failures(next).every(failure => {
    const before = failing.find(f => f.gate === failure.gate);
    if (!before) return !observed.has(failure.gate);
    return failure.exit === before.exit && !!failure.findings.length &&
      failure.findings.every(id => before.findings.includes(id));
  });
}

async function admitPackage(s: Services, batch: Batch, index: number, scope: string[], signal: AbortSignal) {
  const { db } = s.writer;
  const name = `progress:${batch.id}:${index}`;
  if (accepted(db, name)) return;
  const edited = resolved(s.writer, batch, index);
  if (edited === undefined) throw new Error('Missing resolver decision');
  if (edited === null) return;
  const base = required(db);
  const candidate = await s.git.compose(batch.base, edited, base, name);
  if (candidate.tree === base.tree) return;
  await s.git.pin(candidate);
  const job = begin(s.writer, {
    stage: 4, name, base, scope, stream: 'head', dependencies: [], plan: frozen(db).id, policy: 'progress',
  });
  recordCandidate(s.writer, job, candidate, candidate);
  const { gates, verification } = await s.git.checkout(candidate, cwd => check(s, job, candidate, cwd, batch.scope, signal));
  const passed = admits(currentChecks(s.writer, batch, base), gates);
  admission(s.writer, batch, index, job.attempt, verification, passed);
  if (!passed) return fail(s.writer, job, 'Package regressed the workspace baseline');
  signal.throwIfAborted();
  accept(s.writer, job, { disposition: 'administrative' });
}

async function repairWorkspace(s: Services, batch: Batch, signal: AbortSignal) {
  const nodes: FlowNode<Services>[] = [];
  const width = s.spec.verification.stage4ParallelWidth;
  const repairs = gateRepairs(batch.gates, batch.base.tree, { paths: ['.'], id: `local-${batch.id}` });
  const groups = packages(expandedRepairs(s.writer, batch, repairs.findings), ['.']);
  for (const [i, group] of groups.entries()) {
    nodes.push(step({
      id: `resolve-${i}`, dependsOn: i < width ? [] : [`resolve-${i - width}`],
      run: ctx => resolvePackage(s, batch, { ...group, index: i }, repairs, ctx.signal),
    }), step({
      id: `accept-${i}`, dependsOn: [`resolve-${i}`, ...(i ? [`accept-${i - 1}`] : [])],
      run: ctx => admitPackage(s, batch, i, group.paths, ctx.signal),
    }));
  }
  await runGraph(`workspace:${batch.id}`, nodes, s, signal, true);
  conclude(s.writer, batch);
}

async function workspace(s: Services, signal: AbortSignal) {
  const { db } = s.writer;
  const limit = s.spec.verification.maxConvergenceRounds;
  const needed = () => !accepted(db, 'oracle') && rounds(s.writer, 'oracle') < limit;
  await runGraph('functional-convergence', [loop<Services>({
    id: 'round', while: needed, maxIterations: limit, do: [step({
      id: 'workspace', run: async ctx => {
        const batch = pending(s.writer);
        if (batch) await repairWorkspace(s, batch, ctx.signal);
        await inspectWorkspace(s, ctx.signal);
        const reason = stalled(s);
        if (reason && !accepted(db, 'oracle')) exhausted(s.writer, 'oracle', reason);
      },
    })],
  })], s, signal);
  if (!accepted(db, 'oracle')) exhausted(s.writer, 'oracle', `limit of ${limit} rounds`);
}

interface Shard {
  key: string;
  files: string[];
  obligations: string[];
  parity: Record<string, string>;
  retired: RetiredSourceReview[];
  entries: string;
  changes: ParityChange[];
}

interface ReviewGroup {
  key: string;
  unit?: Unit;
  files: Set<string>;
  obligations: string[];
}

function partition(group: ReviewGroup, entries: Map<string, Entry>, parity?: Map<string, ParityChange>,
  retired: readonly RetiredSourceReview[] = []) {
  const maxShardBytes = 60 * 1024;
  const shards: Shard[] = [];
  const sizes: number[] = [];
  let bytes = 0;
  for (const file of [...group.files].sort()) {
    const change = parity?.get(file);
    const entry = JSON.stringify([file, entries.get(file) ?? null]);
    // Reserve half the prompt for source context and instructions. Keep a single large
    // patch intact: the provider delivers oversized individual inputs as read-only files.
    const size = Buffer.byteLength(JSON.stringify([file, entry, JSON.stringify(file), change?.key,
      change && JSON.stringify({ [change.key]: file }), change && JSON.stringify(change)]));
    let shard = shards.at(-1);
    if (!shard || shard.files.length >= 128 || bytes + size > maxShardBytes) {
      shard = { key: shards.length ? `${group.key}:${shards.length + 1}` : group.key,
        files: [], obligations: [], parity: {}, retired: [], entries: '', changes: [] };
      shards.push(shard);
      sizes.push(0);
      bytes = 0;
    }
    bytes += size;
    sizes[sizes.length - 1] = bytes;
    shard.files.push(file);
    if (change) {
      shard.obligations.push(change.key);
      shard.parity[change.key] = file;
      shard.changes.push(change);
    }
  }
  if (!shards.length) throw new Error(`No reviewable files for ${group.key}`);
  const assigned = new Set<string>();
  for (const shard of shards) {
    shard.entries = JSON.stringify(shard.files.map(path => [path, entries.get(path) ?? null]));
    const tasks = group.unit?.tasks.filter(task => task.paths.some(root =>
      shard.files.some(file => file === root || file.startsWith(`${root}/`)))) ?? [];
    for (const id of tasks.flatMap(task => task.obligations)) {
      if (assigned.has(id) || !group.obligations.includes(id)) continue;
      shard.obligations.push(id);
      assigned.add(id);
    }
  }
  shards[0].obligations.push(...group.obligations.filter(id => !assigned.has(id)));
  const sortedRetired = retired.toSorted((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  for (const item of sortedRetired) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item));
    const index = shards.findIndex((_, i) => sizes[i] + itemBytes <= maxShardBytes);
    const target = index >= 0 ? index : 0;
    shards[target].retired.push(item);
    shards[target].obligations.push(item.key);
    sizes[target] += itemBytes;
  }
  return shards;
}

function owner(units: Unit[], file: string) {
  return units.find(u => u.root === '.' || file === u.root || file.startsWith(`${u.root}/`));
}

async function provenance(s: Services, file: string, entry: Entry | null, signal: AbortSignal) {
  const assets = s.spec.source.assets.filter(a => a.role === 'deliverable' && a.targetPath === file);
  if (!entry || assets.length !== 1) throw new Error(`Missing opaque deliverable provenance for ${file}`);
  const { bytes: source, executable } = await readBoundFile(s.source, assets[0].path, signal);
  const mode = executable ? '100755' : '100644';
  if (entry.mode !== mode) throw new Error(`Opaque mode mismatch for ${file}`);
  const target = await s.git.readBlob(entry.blob);
  const blob = blobId(s.git.format, target);
  const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const digest = sha(source);
  if (sha(target) !== digest || blob !== entry.blob) throw new Error(`Opaque identity mismatch for ${file}`);
  return { path: assets[0].path, digest, blob, mode };
}

function requiredScaffold(s: Services) {
  const skeleton = accepted(s.writer.db, 'skeleton');
  if (!skeleton) throw new Error('No scaffold');
  return skeleton;
}

async function shards(s: Services, plan: Plan, subject: Revision, signal: AbortSignal) {
  const units = [...plan.units].sort((a, b) => b.root.split('/').length - a.root.split('/').length ||
    b.root.length - a.root.length || Number(a.root === '.') - Number(b.root === '.'));
  const entries = await s.git.entries(subject);
  const files = [...entries.keys()].sort();
  const workspace: ReviewGroup = { key: 'workspace', files: new Set(), obligations: [] };
  const assignments = new Map<string, ReviewGroup>();
  const parity = new Map<string, ParityChange>();
  const owned = new Set<string>();
  let latest = requiredScaffold(s);
  const baselines = new Map<string, Decision>();
  for (const unit of plan.units) {
    const base = published(s.writer, unit.id);
    baselines.set(unit.id, base);
    if (latest.id < base.id) latest = base;
    const obligations = [...new Set(unit.tasks.flatMap(task => task.obligations))];
    for (const id of obligations) owned.add(id);
    assignments.set(unit.id, { key: `unit:${unit.id}`, unit, files: new Set(), obligations });
  }
  workspace.obligations = plan.obligations.map(o => o.id).filter(id => !owned.has(id));
  for (const file of files) {
    const unit = owner(units, file);
    (unit ? assignments.get(unit.id)! : workspace).files.add(file);
  }
  const ids = new Set(plan.obligations.map(o => o.id));
  function route(file: string, change: ParityChange) {
    const { key } = change;
    if (ids.has(key) || parity.has(file)) throw new Error('Ambiguous parity routing');
    ids.add(key);
    workspace.files.add(file);
    parity.set(file, change);
  }
  const distinct = new Map([...baselines.values(), latest].map(base => [base.commit, base]));
  const declared = new Set(s.spec.source.assets.flatMap(a => a.role === 'deliverable' && a.targetPath ? [a.targetPath] : []));
  for (const baseline of distinct.values()) {
    if (baseline.tree === subject.tree) continue;
    for (const delta of await s.git.delta(baseline, subject)) {
      const file = delta.path;
      const unit = owner(units, file);
      if ((unit ? baselines.get(unit.id)! : latest).commit !== baseline.commit) continue;
      const patch = await s.git.diff(baseline, subject, [file]);
      if (!patch) throw new Error(`Missing patch for ${file}`);
      const binary = /^GIT binary patch$/m.test(patch) || patch.includes('\ufffd');
      const opaque = declared.delete(file) || binary ? await provenance(s, file, delta.after, signal) : undefined;
      route(file, { key: `source-parity-${hash([baseline.tree, delta])}`, delta, opaque, patch: binary ? undefined : patch });
      if (unit && !delta.after) assignments.get(unit.id)!.files.add(file);
    }
  }
  for (const file of declared) {
    const entry = entries.get(file) ?? null;
    const opaque = await provenance(s, file, entry, signal);
    route(file, { key: `source-parity-${hash([file, entry])}`, file, opaque });
  }
  const retired: RetiredSourceReview[] = (plan.retiredSources ?? []).map(item => ({
    key: `retired-source-${hash([item.path, item.reason])}`,
    path: item.path,
    reason: item.reason,
  }));
  for (const item of retired) {
    if (ids.has(item.key)) throw new Error('Ambiguous retired source routing');
    ids.add(item.key);
  }
  if (!workspace.files.size) workspace.files = new Set(files);
  return [...assignments.values()].flatMap(group => partition(group, entries)).concat(partition(workspace, entries, parity, retired));
}

type Review = 'discovery' | 'verdict';

function validateShardClaims(shard: Shard, output: Result) {
  for (const id of output.witnessed) {
    if (Object.hasOwn(shard.parity, id) && !output.citations?.some(c => c.id === id && c.path === shard.parity[id])) {
      throw new ResponseCorrection(`Missing checked citation for ${id}`);
    }
  }
}

type ShardOutcome =
  | { kind: 'incomplete' }
  | { kind: 'repair'; blockers: Issue[]; citations: Result['citations'] }
  | { kind: 'discovery' }
  | { kind: 'certified'; obligations: string[] };

function shardOutcome(review: Review, output: Result): ShardOutcome {
  const blockers = output.findings.filter(blockingFinding);
  if (blockers.length) return { kind: 'repair', blockers, citations: output.citations };
  if (output.status === 'failed') return { kind: 'incomplete' };
  if (review === 'discovery') return { kind: 'discovery' };
  return { kind: 'certified', obligations: output.witnessed };
}

function parityFinding(shard: Shard, subject: Revision, finding: Issue, citations: Result['citations']): RepairFinding {
  const retiredKeys = new Set(shard.retired.map(item => item.key));
  const retiredSources = shard.retired.filter(item => finding.obligations.includes(item.key));
  const relevant = (id: string, path: string) => finding.obligations.includes(id) || finding.paths.includes(path);
  const parity = shard.changes.filter(({ key }) => relevant(key, shard.parity[key]));
  return {
    ...finding,
    id: `parity-${hash([finding.id, [...finding.paths].sort(), finding.category ?? null])}`, rawId: finding.id,
    obligations: finding.obligations.filter(id => !Object.hasOwn(shard.parity, id) && !retiredKeys.has(id)),
    evidence: {
      shard: shard.key, subject: subject.tree, parity,
      ...(retiredSources.length ? { retiredSources } : {}),
      citations: citations?.filter(cite => relevant(cite.id, cite.path)),
    },
  };
}

interface RoundRequest {
  kind: Review;
  base: Decision;
  subject: Revision;
  signal: AbortSignal;
  pass: number;
  certification?: { boundary: 'verified' | 'final'; gates: Gate[]; job: Attempt };
}

async function reviewShard(s: Services, { kind, base, subject, signal }: RoundRequest, roundId: number, shard: Shard) {
  const previous = review(s.writer, roundId, shard.key) ?? reuseMatchingShardReview(s.writer, roundId, shard.key);
  if (previous) return shardOutcome(kind, previous);
  const { plan, id } = frozen(s.writer.db);
  const unit = plan.units.find(unit => shard.key === `unit:${unit.id}` || shard.key.startsWith(`unit:${unit.id}:`));
  if (shard.key.startsWith('unit:') && !unit) throw new Error(`Missing context unit: ${shard.key}`);
  const name = `${kind}:${roundId}:${shard.key}`;
  const job = begin(s.writer, {
    name, stage: 5, plan: id, stream: `private:${name}`, dependencies: [], base, policy: 'parity', scope: shard.files,
  });
  const brief = {
    design: plan, unit, contextScope: unit ? { kind: 'unit' as const, unitId: unit.id } : { kind: 'workspace' as const },
    selection: {
      paths: shard.files, obligations: shard.obligations, affected: shard.obligations,
      details: {
        shard: shard.key, sourceParity: shard.parity,
        ...(shard.retired.length ? { retiredSources: shard.retired } : {}),
      },
    },
    job: kind, evidence: parityEvidence(subject.tree, shard.entries, shard.changes),
  };
  try {
    const response = await s.git.checkout(subject, async cwd => {
      const verdict = await launchStageAgent(s, {
        job, brief, role: 'auditor', target: subject, cwd, signal, scope: shard.files,
        validate: async output => {
          validateShardClaims(shard, output);
          await validateCitationLines(cwd, output);
        },
      });
      const after = await s.git.snapshot(cwd, subject, [], 'check read-only parity review');
      if (after.tree !== subject.tree) throw new Error('Auditor modified subject');
      return verdict;
    });
    const outcome = shardOutcome(kind, response.output);
    if (outcome.kind === 'incomplete') {
      fail(s.writer, job, `Failed ${kind} for ${shard.key}: incomplete review`);
    } else {
      const blockers = outcome.kind === 'repair' ? outcome.blockers.length : 0;
      recordReview(s.writer, roundId, shard.key, response.id, job.attempt, blockers);
    }
    return outcome;
  } catch (error) {
    if (error instanceof ResponseCorrection) fail(s.writer, job, error.message);
    throw error;
  }
}

async function auditShards(s: Services, request: RoundRequest) {
  const { base, subject, kind, signal, pass, certification } = request;
  const { plan, id } = frozen(s.writer.db);
  const all = await shards(s, plan, subject, signal);
  const roundId = round(s.writer, certification?.boundary ?? 'verified', base, subject, pass, {
    kind, plan: id, profile: s.writer.profile,
    gates: certification && gateFingerprint(certification.gates),
    dependencies: plan.units.map(unit => required(s.writer.db, `unit:${unit.id}`).id),
    shards: all.map(shard => ({
      key: shard.key, files: shard.files, obligations: shard.obligations, digest: hash(shard),
    })),
  });
  const reviews = new Map<Shard, ShardOutcome>(all.map(shard => [shard, { kind: 'incomplete' }]));
  const nodes = all.map(shard => step<Services>({
    id: shard.key, run: async ctx => {
      reviews.set(shard, await reviewShard(s, { ...request, signal: ctx.signal }, roundId, shard));
    },
  }));
  await runGraph(`parity:${roundId}`, nodes, s, signal, true);
  const { issues, verdicts, debt } = collectReviews(s, subject, plan, reviews);
  if (certification && !issues.size) {
    const settlements = settle(s.spec, {
      scope: 'cold', stage: 5, units: plan.units, tree: subject.tree, profile: s.writer.profile, baseline: s.baseline,
      requiredTests: protectedTests(s.writer.db, certification.job),
    }, certification.gates, debt, verdicts);
    recordSettlements(s.writer, certification.job.attempt, roundId, settlements);
    const open = settlements.filter(record => record.status === 'open');
    if (open.length) throw new Error(`Outstanding obligations: ${open.map(record => record.id).join(', ')}`);
  }
  return [...issues.values()];
}

function collectReviews(s: Services, subject: Revision, plan: Plan, reviews: ReadonlyMap<Shard, ShardOutcome>) {
  const issues = new Map<string, RepairFinding>();
  const provisional = provisionalUnits(s.writer);
  const pending = new Set(plan.units.filter(u => provisional.has(u.id)).flatMap(u => u.tasks.flatMap(t => t.obligations)));
  const debt: Debt[] = [];
  const verdicts: Verdict[] = [];
  const profile = verificationProfile(s.spec);
  for (const [shard, outcome] of reviews) {
    const retiredKeys = new Set(shard.retired.map(item => item.key));
    for (const id of shard.obligations) {
      debt.push({
        id, shard: shard.key,
        kind: pending.has(id) ? 'provisional' : Object.hasOwn(shard.parity, id) || retiredKeys.has(id) ? 'review' : 'routed',
      });
    }
    switch (outcome.kind) {
      case 'incomplete': throw new Error(`Failed shard ${shard.key}: incomplete review`);
      case 'discovery': break;
      case 'certified':
        for (const id of outcome.obligations) verdicts.push({ id, shard: shard.key, tree: subject.tree, profile, passed: true });
        break;
      case 'repair':
        outcome.blockers.forEach(blocker => {
          const finding = parityFinding(shard, subject, blocker, outcome.citations);
          if (!issues.has(finding.id) || finding.severity === 'critical') issues.set(finding.id, finding);
        });
        break;
    }
  }
  return { issues, debt, verdicts };
}

async function parity(s: Services, signal: AbortSignal) {
  const { db } = s.writer;
  const { plan, id } = frozen(db);
  const oracle = accepted(db, 'oracle');
  if (!oracle) throw new Error('Parity requires a passing oracle boundary');
  const parityWork = {
    design: plan, stage: 5, stream: 'head', plan: id, scope: ['.'], convergence: true, contextScope: { kind: 'workspace' as const },
    dependencies: plan.units.map(u => `unit:${u.id}`),
  };
  const limit = s.spec.verification.maxConvergenceRounds;
  let remaining = limit;
  for (const pass of [1, 2]) {
    const name = `parity:${pass}`;
    if (accepted(db, name)) continue;
    const base = required(db);
    const findings = await auditShards(s, { base, subject: base, kind: 'discovery', pass, signal });
    if (!findings.length) break;
    if (--remaining < 1) exhausted(s.writer, 'verified', `No repair round for ${findings.length} blockers`);
    await decide(s, {
      ...parityWork, name, base, policy: 'parity', findings, effects: { disposition: 'publish' },
      onAudit: (subject, signal) => auditShards(s, { base, subject, kind: 'verdict', pass, signal }),
    }, remaining, signal);
    remaining -= failuresInSession(s.writer, name);
  }
  const base = required(db);
  await decide(s, {
    ...parityWork, name: 'verified', base, policy: 'verified', effects: { disposition: 'publish', boundary: 'verified' },
    onAudit: (subject, signal, gates, job) => auditShards(s, { base, subject, kind: 'verdict', pass: 0, signal,
      certification: { boundary: 'verified', gates, job } }),
  }, remaining, signal);
}

export async function converge(s: Services, signal: AbortSignal, verifyParity: boolean) {
  if (accepted(s.writer.db, verifyParity ? 'verified' : 'oracle')) return;
  if (verifyParity) await parity(s, signal);
  else await workspace(s, signal);
}

export async function finalize(s: Services, signal: AbortSignal) {
  const { db } = s.writer;
  if (accepted(db, 'final')) return;
  const { plan, id } = frozen(db);
  const base = required(db);
  if (base.name !== 'verified') throw new Error('Finalization requires verified integration');
  const limit = 1 + s.spec.verification.maxFinalRetries;
  const stream = 'private:final';
  const finalWork = { design: plan, stage: 5, plan: id, scope: ['.'], contextScope: { kind: 'workspace' as const } };
  const { tests, documentation } = plan.finalization;
  if (tests.some(path => !isTestPath(s.spec, path))) throw new Error('E2E paths must be pack-declared test files');
  const scenarios = s.baseline ? baselineScenarios(s.baseline) : [];
  const e2e = await decide(s, {
    ...finalWork, name: 'final:e2e-tester', stream, role: 'finalizer', job: 'test', policy: 'parity', dependencies: ['head'],
    finalization: { files: await s.git.entries(base), scenarios },
    selection: { paths: tests, obligations: [] }, auditScope: tests,
    base, authoredPaths: tests, effects: { disposition: 'retain' },
  }, limit, signal);
  const testEntries = await s.git.entries(e2e);
  const protectedPaths = storedProtectedPaths(s.writer.db, e2e.work).filter(file => testEntries.has(file));
  const docs = await decide(s, {
    ...finalWork, name: 'final:doc-writer', stream, role: 'finalizer', job: 'docs', policy: 'parity', dependencies: ['head'],
    finalization: { files: testEntries, checks: workspaceChecks(s.writer, e2e) },
    selection: { paths: documentation, obligations: [] }, auditScope: documentation,
    base: e2e, authoredPaths: documentation, protectedPaths, effects: { disposition: 'retain' },
  }, limit, signal);
  const finalEntries = await s.git.entries(docs);
  const missing = [...tests, ...documentation].filter(file => !finalEntries.has(file));
  if (missing.length) throw new Error(`Finalization is missing planned files: ${missing.sort().join(', ')}`);
  await decide(s, {
    ...finalWork, name: 'final', stream: 'head', base, dependencies: [stream], policy: 'final', convergence: true,
    protectedPaths, deltas: [{ from: base, to: docs }], effects: { disposition: 'publish', boundary: 'final' },
    onAudit: async (candidate, signal, gates, job) => {
      const entries = await s.git.entries(candidate);
      if (protectedPaths.some(file => !testEntries.has(file) || !entries.has(file) || hash(testEntries.get(file)) !== hash(entries.get(file)))) {
        throw new Error('Cannot replace a pinned end-to-end reproducer');
      }
      return auditShards(s, { base, subject: candidate, kind: 'verdict', pass: 0, signal, certification: { boundary: 'final', gates, job } });
    },
  }, s.spec.verification.maxConvergenceRounds, signal);
}
