import { createHash } from 'node:crypto';
import { loop, step, type FlowNode } from '@cadre-dev/framework/flow';
import type { Gate, Issue, Plan, Result, Revision, Unit } from '../contracts.ts';
import { readBoundFile } from '../knowledge/index.ts';
import { isTestPath } from '../languages/index.ts';
import { verificationProfile } from '../spec.ts';
import { accept } from '../state/accept.ts';
import { accepted, begin, fail, frozen, packageEnd, recordCandidate, required,
  verifyEnd, verifyStart, type Attempt, type Decision } from '../state/facts.ts';
import { hash } from '../state/schema.ts';
import { blobId, type Entry } from '../workspace/index.ts';
import { admission, blocked, conclude, currentChecks, exhausted, expandedRepairs, failuresInSession, outcomes, pending,
  provisionalUnits, published, recordGrants, recordResolution, recordReview, recordSettlements, recoverResolution, resolved, review, round, rounds,
  type Batch } from '../state/rounds.ts';
import { settle, type Debt, type Verdict } from '../verification/index.ts';
import { charter, decide, invoke, packages, runGraph, seedFindings, type Services } from './operations.ts';

function failures(gates: readonly Gate[]) {
  return gates.filter(g => !g.passed).map(g => ({
    gate: g.name, exit: g.exitCode ?? null,
    findings: (g.findings ?? []).map(f => hash([f.id, f.category ?? null, f.severity ?? null, [...f.paths].sort()])).sort(),
  })).sort((a, b) => a.gate.localeCompare(b.gate));
}

function repairs(gates: readonly Gate[]) {
  return gates.filter(g => !g.passed).flatMap(g => (g.findings ?? []).map(f => ({
    ...f, id: `gate-${hash([g.name, f.id])}`,
  })));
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
  const key = round(s.writer, 'oracle', base, base, job.attempt, ['workspace', 'cold']);
  recordCandidate(s.writer, job, base, base);
  const passed = await s.git.checkout(base, async cwd => {
    for (const scope of ['workspace', 'cold'] as const) {
      const { gates, verification } = await check(s, job, base, cwd, scope, signal);
      if (gates.every(g => g.passed)) continue;
      const findings = repairs(gates);
      const signature = hash(failures(gates));
      blocked(s.writer, key, verification, signature, !!findings.length);
      const reason = gates.filter(g => !g.passed).map(g => `${g.name}: ${g.diagnostics}`).join('\n');
      fail(s.writer, job, reason);
      if (!findings.length) exhausted(s.writer, 'oracle', `No authorized repair paths: ${reason}`);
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
  if (preceding.length === 4 && preceding.every(r => r.conclusion === 'edited' && r.signature === rows[0].signature)) {
    return 'four unchanged failures after edits';
  }
}

function sameFiles(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && new Set(a).size === a.length && a.every(file => b.includes(file));
}

async function resolvePackage(s: Services, batch: Batch, index: number, item: ReturnType<typeof packages>[number],
  signal: AbortSignal) {
  const { db } = s.writer;
  const { plan, id } = frozen(db);
  const name = `resolver:${batch.id}:${index}`;
  const { base } = batch;
  if (resolved(s.writer, batch, index) !== undefined || recoverResolution(s.writer, batch, index, name)) return;
  const job = begin(s.writer, {
    stage: 4, name, stream: `private:${name}`, base, plan: id, policy: 'progress', scope: item.paths, dependencies: [],
  });
  seedFindings(s.writer, job, item.findings);
  await s.git.checkout(base, async cwd => {
    const response = await invoke(s, job, charter(plan), 'resolver', base, cwd, signal, item.paths, item.findings);
    const { output, id: assignment } = response;
    if (output.scopeRequests?.length) recordGrants(s.writer, assignment, item.paths, repairs(batch.gates), output.scopeRequests);
    if (output.status !== 'pass' || output.findings.length || output.apiChangeRequest || output.scopeRequests?.length) {
      fail(s.writer, job, `Rejected resolver: ${output.summary}`);
    } else {
      const edited = await s.git.snapshot(cwd, base, item.paths, name);
      const files = await s.git.changed(base, edited);
      if (!output.outputFiles || !sameFiles(output.outputFiles, files)) {
        fail(s.writer, job, 'Resolver output does not match the actual delta');
      } else {
        await s.git.pin(edited);
        packageEnd(s.writer, assignment, edited);
      }
    }
    recordResolution(s.writer, batch, index, assignment, job.attempt);
  });
}

function admits(previous: Gate[], next: Gate[]) {
  const failing = failures(previous);
  return failures(next).every(failure => {
    const before = failing.find(f => f.gate === failure.gate);
    return before && failure.exit === before.exit && !!failure.findings.length &&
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
  const groups = packages(expandedRepairs(s.writer, batch, repairs(batch.gates)), ['.']);
  for (const [i, item] of groups.entries()) {
    nodes.push(step({
      id: `resolve-${i}`, dependsOn: i < width ? [] : [`resolve-${i - width}`],
      run: ctx => resolvePackage(s, batch, i, item, ctx.signal),
    }), step({
      id: `accept-${i}`, dependsOn: [`resolve-${i}`, ...(i ? [`accept-${i - 1}`] : [])],
      run: ctx => admitPackage(s, batch, i, item.paths, ctx.signal),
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
  sources: string[];
  obligations: string[];
  parity: Record<string, string>;
  evidence: string[];
}

interface ReviewGroup {
  key: string;
  unit?: Unit;
  files: Set<string>;
  obligations: string[];
}

interface ParityItem {
  key: string;
  evidence: string;
}

function partition(group: ReviewGroup, entries: Map<string, Entry>, parity?: Map<string, ParityItem>) {
  const shards: Shard[] = [];
  let bytes = 0;
  for (const file of [...group.files].sort()) {
    const item = parity?.get(file);
    const entry = JSON.stringify([file, entries.get(file) ?? null]);
    // Reserve half the prompt for source context and instructions. Keep a single large
    // patch intact: the provider delivers oversized individual inputs as read-only files.
    const size = Buffer.byteLength(JSON.stringify([file, entry, JSON.stringify(file), item?.key,
      item && JSON.stringify({ [item.key]: file }), item?.evidence]));
    let shard = shards.at(-1);
    if (!shard || shard.files.length >= 128 || bytes + size > 60 * 1024) {
      shard = { key: shards.length ? `${group.key}:${shards.length + 1}` : group.key,
        files: [], sources: [], obligations: [], parity: {}, evidence: [] };
      shards.push(shard);
      bytes = 0;
    }
    bytes += size;
    shard.files.push(file);
    if (item) {
      shard.obligations.push(item.key);
      shard.parity[item.key] = file;
      shard.evidence.push(item.evidence);
    }
  }
  if (!shards.length) throw new Error(`No reviewable files for ${group.key}`);
  const assigned = new Set<string>();
  for (const shard of shards) {
    shard.evidence.unshift(JSON.stringify(shard.files.map(path => [path, entries.get(path) ?? null])));
    const tasks = group.unit?.tasks.filter(task => task.paths.some(root =>
      shard.files.some(file => file === root || file.startsWith(`${root}/`)))) ?? [];
    shard.sources = [...new Set(tasks.flatMap(t => t.sources))];
    for (const task of tasks) for (const id of task.obligations) {
      if (!assigned.has(id) && group.obligations.includes(id)) {
        shard.obligations.push(id);
        assigned.add(id);
      }
    }
  }
  shards[0].obligations.push(...group.obligations.filter(id => !assigned.has(id)));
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

async function shards(s: Services, plan: Plan, subject: Revision, signal: AbortSignal) {
  const { db } = s.writer;
  const units = [...plan.units].sort((a, b) => b.root.split('/').length - a.root.split('/').length ||
    b.root.length - a.root.length || Number(a.root === '.') - Number(b.root === '.'));
  const entries = await s.git.entries(subject);
  const files = [...entries.keys()].sort();
  const workspace: ReviewGroup = { key: 'workspace', files: new Set(), obligations: [] };
  const assignments = new Map<string, ReviewGroup>();
  const parity = new Map<string, ParityItem>();
  const assigned = new Set<string>();
  const skeleton = accepted(db, 'skeleton');
  if (!skeleton) throw new Error('No scaffold');
  let latest = skeleton;
  const baselines = new Map<string, Decision>();
  for (const unit of plan.units) {
    const base = published(s.writer, unit.id);
    baselines.set(unit.id, base);
    if (latest.id < base.id) latest = base;
    const obligations: string[] = [];
    for (const task of unit.tasks) for (const id of task.obligations) {
      if (!assigned.has(id)) obligations.push(id);
      assigned.add(id);
    }
    assignments.set(unit.id, { key: `unit:${unit.id}`, unit, files: new Set(), obligations });
  }
  workspace.obligations = plan.obligations.map(o => o.id).filter(id => !assigned.has(id));
  for (const file of files) {
    const unit = owner(units, file);
    (unit ? assignments.get(unit.id)! : workspace).files.add(file);
  }
  const ids = new Set(plan.obligations.map(o => o.id));
  function route(file: string, key: string, details: object) {
    if (ids.has(key) || parity.has(file)) throw new Error('Ambiguous parity routing');
    ids.add(key);
    workspace.files.add(file);
    parity.set(file, { key, evidence: JSON.stringify({ key, ...details }) });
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
      route(file, `source-parity-${hash([baseline.tree, delta])}`, { delta, opaque, patch: binary ? undefined : patch });
      if (unit && !delta.after) assignments.get(unit.id)!.files.add(file);
    }
  }
  for (const file of declared) {
    const entry = entries.get(file) ?? null;
    const opaque = await provenance(s, file, entry, signal);
    route(file, `source-parity-${hash([file, entry])}`, { file, opaque });
  }
  if (!workspace.files.size) workspace.files = new Set(files);
  return [...assignments.values()].flatMap(group => partition(group, entries)).concat(partition(workspace, entries, parity));
}

type Review = 'discovery' | 'verdict';

function validate(shard: Shard, output: Result, kind: Review) {
  if (output.apiChangeRequest || output.scopeRequests?.length || !sameFiles(output.checkedFiles ?? [], shard.files)) {
    throw new Error(`Invalid ${kind} coverage for ${shard.key}`);
  }
  const blocking = output.findings.filter(f => f.severity !== 'minor' && f.severity !== 'info');
  if (output.status !== 'pass' && !output.findings.length) throw new Error(`Failed ${kind} for ${shard.key}`);
  if (output.witnessed.some(id => !shard.obligations.includes(id)) ||
    new Set(output.witnessed).size !== output.witnessed.length ||
    output.findings.some(f => f.obligations.some(id => !shard.obligations.includes(id)))) {
    throw new Error(`Invalid ${kind} ownership for ${shard.key}`);
  }
  if (kind === 'verdict' && !blocking.length && !sameFiles(output.witnessed, shard.obligations)) {
    throw new Error(`Incomplete verdicts for ${shard.key}`);
  }
  for (const id of output.witnessed) {
    const citations = output.citations?.filter(c => c.id === id);
    if (!citations?.length || citations.some(c => !shard.files.includes(c.path)) ||
      (Object.hasOwn(shard.parity, id) && !citations.some(c => c.path === shard.parity[id]))) {
      throw new Error(`Missing checked citation for ${id}`);
    }
  }
  return blocking;
}

async function auditShards(s: Services, base: Decision, subject: Revision, kind: Review,
  pass: number, signal: AbortSignal, certification?: { boundary: 'verified' | 'final'; gates: Gate[]; job: Attempt }) {
  const { plan, id } = frozen(s.writer.db);
  const all = await shards(s, plan, subject, signal);
  const key = round(s.writer, certification?.boundary ?? 'verified', base, subject, pass, {
    kind, plan: id, shards: all.map(shard => ({
      key: shard.key, files: shard.files, obligations: shard.obligations, digest: hash(shard),
    })),
  });
  const nodes = all.map(shard => step<Services>({
    id: shard.key, run: async ctx => {
      if (review(s.writer, key, shard.key)) return;
      const name = `${kind}:${key}:${shard.key}`;
      const job = begin(s.writer, {
        name, stage: 5, plan: id, stream: `private:${name}`, dependencies: [], base,
        policy: 'parity', scope: shard.files,
      });
      const brief = {
        ...charter(plan), job: kind, sources: shard.sources, obligations: shard.obligations,
        instructions: JSON.stringify({ files: shard.files, shard: shard.key, sourceParity: shard.parity,
          obligations: plan.obligations.filter(o => shard.obligations.includes(o.id)),
          contract: charter(plan).instructions, requirement: 'Cite each source parity item at its exact path, including deletions.' }),
        evidence: shard.evidence.join('\n'),
      };
      const { id: assignment, output } = await s.git.checkout(subject, async cwd => {
        const response = await invoke(s, job, brief, 'auditor', subject, cwd, ctx.signal, shard.files);
        const after = await s.git.snapshot(cwd, subject, [], 'check read-only parity review');
        if (after.tree !== subject.tree) throw new Error('Auditor modified subject');
        return response;
      });
      let blockers: number;
      try {
        blockers = validate(shard, output, kind).length;
      } catch (error) {
        fail(s.writer, job, String(error));
        throw error;
      }
      recordReview(s.writer, key, shard.key, assignment, job.attempt, blockers);
    },
  }));
  await runGraph(`parity:${key}`, nodes, s, signal, true);
  const issues = new Map<string, Issue>();
  const provisional = provisionalUnits(s.writer);
  const pending = new Set(plan.units.filter(u => provisional.has(u.id)).flatMap(u => u.tasks.flatMap(t => t.obligations)));
  const debt: Debt[] = [];
  const verdicts: Verdict[] = [];
  const profile = verificationProfile(s.spec);
  for (const shard of all) {
    const output = review(s.writer, key, shard.key);
    if (!output) throw new Error(`Incomplete parity shard ${shard.key}`);
    for (const id of shard.obligations) {
      debt.push({ id, shard: shard.key, kind: pending.has(id) ? 'provisional' : Object.hasOwn(shard.parity, id) ? 'review' : 'routed' });
    }
    for (const id of output.witnessed) {
      verdicts.push({ id, shard: shard.key, tree: subject.tree, profile, passed: true });
    }
    for (const finding of validate(shard, output, kind)) {
      const id = `parity-${hash([finding.id, [...finding.paths].sort(), finding.category ?? null])}`;
      const prior = issues.get(id);
      if (!prior || finding.severity === 'critical') issues.set(id, { ...finding, id,
        obligations: finding.obligations.filter(o => !Object.hasOwn(shard.parity, o)) });
    }
  }
  if (certification && !issues.size) {
    const answers = settle(s.spec, {
      scope: 'cold', stage: 5, units: plan.units, tree: subject.tree, profile, baseline: s.baseline,
    }, certification.gates, debt, verdicts);
    recordSettlements(s.writer, certification.job.attempt, key, answers);
    const open = answers.filter(answer => answer.status === 'open');
    if (open.length) throw new Error(`Outstanding obligations: ${open.map(item => item.id).join(', ')}`);
  }
  return [...issues.values()];
}

async function parity(s: Services, signal: AbortSignal) {
  const { db } = s.writer;
  const { plan, id } = frozen(db);
  const oracle = accepted(db, 'oracle');
  if (!oracle) throw new Error('Parity requires a passing oracle boundary');
  const common = {
    ...charter(plan), stage: 5, stream: 'head', plan: id, scope: ['.'], convergence: true,
    dependencies: plan.units.map(u => `unit:${u.id}`),
  };
  const limit = s.spec.verification.maxConvergenceRounds;
  let remaining = limit;
  for (const pass of [1, 2]) {
    const name = `parity:${pass}`;
    if (accepted(db, name)) continue;
    const base = required(db);
    const findings = await auditShards(s, base, base, 'discovery', pass, signal);
    if (!findings.length) break;
    if (--remaining < 1) exhausted(s.writer, 'verified', `No repair round for ${findings.length} blockers`);
    await decide(s, {
      ...common, name, base, policy: 'parity', findings, effects: { disposition: 'publish' },
      onAudit: (candidate, signal) => auditShards(s, base, candidate, 'verdict', pass, signal),
    }, remaining, signal);
    remaining -= failuresInSession(s.writer, name);
  }
  const base = required(db);
  await decide(s, {
    ...common, name: 'verified', base, policy: 'verified', effects: { disposition: 'publish', boundary: 'verified' },
    onAudit: (candidate, signal, gates, job) => auditShards(s, base, candidate, 'verdict', 0, signal,
      { boundary: 'verified', gates, job }),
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
  const common = { ...charter(plan), stage: 5, plan: id, scope: ['.'] };
  const { tests, documentation } = plan.finalization;
  if (tests.some(path => !isTestPath(s.spec, path))) throw new Error('E2E paths must be pack-declared test files');
  const e2e = await decide(s, {
    ...common, name: 'final:e2e-tester', stream, role: 'e2e-tester', policy: 'parity', dependencies: ['head'],
    base, authoredPaths: tests, effects: { disposition: 'retain' },
  }, limit, signal);
  const protectedPaths = (await s.git.changed(base, e2e)).filter(file => isTestPath(s.spec, file));
  const docs = await decide(s, {
    ...common, name: 'final:doc-writer', stream, role: 'doc-writer', policy: 'parity', dependencies: ['head'],
    base: e2e, authoredPaths: documentation, protectedPaths, effects: { disposition: 'retain' },
  }, limit, signal);
  const testEntries = await s.git.entries(e2e);
  await decide(s, {
    ...common, name: 'final', stream: 'head', base, dependencies: [stream], policy: 'final', convergence: true,
    protectedPaths, deltas: [{ from: base, to: docs }], effects: { disposition: 'publish', boundary: 'final' },
    onAudit: async (candidate, signal, gates, job) => {
      const entries = await s.git.entries(candidate);
      if (protectedPaths.some(file => !testEntries.has(file) || !entries.has(file) || hash(testEntries.get(file)) !== hash(entries.get(file)))) {
        throw new Error('Cannot replace a pinned end-to-end reproducer');
      }
      return auditShards(s, base, candidate, 'verdict', 0, signal, { boundary: 'final', gates, job });
    },
  }, s.spec.verification.maxConvergenceRounds, signal);
}
