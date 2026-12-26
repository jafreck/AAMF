import { step } from '@cadre-dev/framework/flow';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dirname } from 'node:path/posix';
import {
  blockingFinding,
  isDeferredFinding,
  type Gate,
  type Issue,
  type ParityChange,
  type Plan,
  type Revision,
  type TestIdentity,
  type Unit,
  type Verification,
} from '../contracts.ts';
import { isLockfile, language } from '../languages/index.ts';
import { parityEvidence, repairEvidence, reviewSelection } from '../policy/context.ts';
import { gateDiagnostics, gateRepairs, type GateRepairObservation } from '../policy/repair.ts';
import {
  completeStep,
  failStep,
  listOpenFindings,
  listOutOfScopeEdits,
  pauseStep,
  recordFindings,
  recordGateRuns,
  recordOutOfScopeEdits,
  reviewOutOfScopeEdits,
  startStep,
  updateFindingsStatus,
  updateUnitState,
  type RecordFindingInput,
} from '../state/execution.ts';
import { hash } from '../state/schema.ts';
import { PreimageConflictError, type Entry } from '../workspace/index.ts';
import { runGraph } from './graph.ts';
import { validateCitationLines } from '../verification/citations.ts';
import { launchStageAgent } from './invocation.ts';
import { pathsOverlap } from './locks.ts';
import {
  ParityBudgetPausedError,
  VerificationBudgetPausedError,
  type Services,
} from './services.ts';

export interface RepairCluster {
  readonly id: string;
  readonly repairGroup?: string;
  readonly findings: readonly Issue[];
  readonly paths: readonly string[];
  readonly obligations: readonly string[];
}

interface MutableCluster {
  repairGroup?: string;
  findings: Issue[];
  paths: Set<string>;
  obligations: Set<string>;
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function parentDirs(paths: ReadonlySet<string>): Set<string> {
  const dirs = new Set<string>();
  for (const file of paths) dirs.add(dirname(file));
  return dirs;
}

function overlapCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  for (const item of a) if (b.has(item)) count++;
  return count;
}

function clustersOverlap(a: MutableCluster, b: MutableCluster): boolean {
  for (const left of a.paths) {
    for (const right of b.paths) {
      if (pathsOverlap(left, right)) return true;
    }
  }
  return false;
}

function mergeTwoClusters(a: MutableCluster, b: MutableCluster): MutableCluster {
  const repairGroup = a.repairGroup !== undefined && a.repairGroup === b.repairGroup ? a.repairGroup : undefined;
  return {
    repairGroup,
    findings: [...a.findings, ...b.findings],
    paths: new Set([...a.paths, ...b.paths]),
    obligations: new Set([...a.obligations, ...b.obligations]),
  };
}

function clusterKey(cluster: MutableCluster): string {
  const firstPath = uniqueSorted(cluster.paths)[0] ?? '';
  const firstId = [...cluster.findings].map(f => f.id).sort()[0] ?? '';
  return `${firstPath}\u0000${firstId}`;
}

export function partitionFindings(findings: readonly Issue[], maxAgents: number): RepairCluster[] {
  if (!findings.length) return [];
  const limit = Math.max(1, maxAgents);

  const grouped = new Map<string, MutableCluster>();
  const initial: MutableCluster[] = [];
  for (const finding of findings) {
    if (finding.repairGroup) {
      let existing = grouped.get(finding.repairGroup);
      if (!existing) {
        existing = {
          repairGroup: finding.repairGroup,
          findings: [],
          paths: new Set(),
          obligations: new Set(),
        };
        grouped.set(finding.repairGroup, existing);
        initial.push(existing);
      }
      existing.findings.push(finding);
      for (const p of finding.paths) existing.paths.add(p);
      for (const o of finding.obligations) existing.obligations.add(o);
    } else {
      initial.push({
        findings: [finding],
        paths: new Set(finding.paths),
        obligations: new Set(finding.obligations),
      });
    }
  }

  const parent = initial.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < initial.length; i++) {
    for (let j = i + 1; j < initial.length; j++) {
      if (clustersOverlap(initial[i], initial[j])) union(i, j);
    }
  }

  const disjointMap = new Map<number, MutableCluster>();
  for (let i = 0; i < initial.length; i++) {
    const root = find(i);
    const current = disjointMap.get(root);
    disjointMap.set(root, current ? mergeTwoClusters(current, initial[i]) : initial[i]);
  }
  const clusters = [...disjointMap.values()];

  while (clusters.length > limit) {
    let bestI = 0;
    let bestJ = 1;
    let bestScore: [number, number, number, string, string] | undefined;

    for (let i = 0; i < clusters.length; i++) {
      const dirsA = parentDirs(clusters[i].paths);
      for (let j = i + 1; j < clusters.length; j++) {
        const dirsB = parentDirs(clusters[j].paths);
        const sharedDirs = overlapCount(dirsA, dirsB);
        const sharedObl = overlapCount(clusters[i].obligations, clusters[j].obligations);
        const combinedCount = clusters[i].findings.length + clusters[j].findings.length;
        const keyA = clusterKey(clusters[i]);
        const keyB = clusterKey(clusters[j]);
        const score: [number, number, number, string, string] = [
          sharedDirs,
          sharedObl,
          -combinedCount,
          keyA < keyB ? keyA : keyB,
          keyA < keyB ? keyB : keyA,
        ];
        if (!bestScore || compareMergeScore(score, bestScore) > 0) {
          bestScore = score;
          bestI = i;
          bestJ = j;
        }
      }
    }

    const merged = mergeTwoClusters(clusters[bestI], clusters[bestJ]);
    clusters.splice(bestJ, 1);
    clusters.splice(bestI, 1, merged);
  }

  return clusters
    .sort((a, b) => clusterKey(a).localeCompare(clusterKey(b)))
    .map((cluster, index) => ({
      id: `cluster-${index + 1}`,
      ...(cluster.repairGroup ? { repairGroup: cluster.repairGroup } : {}),
      findings: [...cluster.findings].sort((a, b) => a.id.localeCompare(b.id)),
      paths: uniqueSorted(cluster.paths),
      obligations: uniqueSorted(cluster.obligations),
    }));
}

function compareMergeScore(
  a: [number, number, number, string, string],
  b: [number, number, number, string, string],
): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  if (a[2] !== b[2]) return a[2] - b[2];
  if (a[3] !== b[3]) return b[3].localeCompare(a[3]);
  return b[4].localeCompare(a[4]);
}

export interface GateClassification {
  readonly passed: boolean;
  readonly gates: readonly Gate[];
  readonly hard: readonly Gate[];
  readonly advisory: readonly Gate[];
  readonly hardFindings: readonly Issue[];
  readonly advisoryFindings: readonly Issue[];
  readonly observation: (findingId: string) => GateRepairObservation;
}

export function classifyGates(
  gates: readonly Gate[],
  scope: Verification['scope'],
  stage: number,
  options: { subject?: string; fallbackPaths?: readonly string[]; fallbackId?: string } = {},
): GateClassification {
  const hard: Gate[] = [];
  const advisory: Gate[] = [];
  const classified: Gate[] = [];

  for (const gate of gates) {
    if (gate.passed) {
      classified.push({ ...gate, severity: gate.severity ?? 'hard' });
      continue;
    }
    const nonBlockingOnly = Boolean(gate.findings?.length)
      && gate.findings!.every(f => !blockingFinding(f) || isDeferredFinding(f, stage));
    const isAdvisory = gate.severity === 'advisory'
      || (gate.severity === undefined && nonBlockingOnly)
      || (gate.severity === undefined && scope === 'unit' && stage === 3 && gate.name.includes('lint') && nonBlockingOnly);
    const tagged: Gate = { ...gate, severity: isAdvisory ? 'advisory' : 'hard' };
    classified.push(tagged);
    if (isAdvisory) advisory.push(tagged);
    else hard.push(tagged);
  }

  const fallbackPaths = options.fallbackPaths?.length ? [...options.fallbackPaths] : ['.'];
  const subject = options.subject ?? `${scope}:${stage}`;
  const fallbackId = options.fallbackId ?? `gate-${scope}-${stage}`;
  const hardRepairs = gateRepairs(hard, subject, { paths: fallbackPaths, id: fallbackId });

  const advisoryFindings: Issue[] = [];
  for (const gate of advisory) {
    if (gate.findings?.length) {
      for (const finding of gate.findings) {
        advisoryFindings.push({
          ...finding,
          id: `advisory-${hash([gate.name, finding.id])}`,
          rawId: finding.rawId ?? finding.id,
          severity: finding.severity ?? 'minor',
          deferredToStage: finding.deferredToStage ?? (stage < 4 ? 4 : 5),
        });
      }
    } else {
      advisoryFindings.push({
        id: `advisory-${hash([gate.name, gate.diagnostics])}`,
        message: gate.diagnostics || `Advisory gate failure: ${gate.name}`,
        paths: fallbackPaths,
        obligations: [],
        severity: 'minor',
        deferredToStage: stage < 4 ? 4 : 5,
      });
    }
  }

  return {
    passed: hard.length === 0,
    gates: classified,
    hard,
    advisory,
    hardFindings: hardRepairs.findings,
    advisoryFindings,
    observation: hardRepairs.observation,
  };
}

export interface MergeContext {
  readonly stage: number;
  readonly unitId?: string | null;
  readonly taskId?: string | null;
  readonly plan?: Plan;
  readonly unit?: Unit;
  readonly message: string;
}

const conflictMarkerPattern = /^(?:<{7}|={7}|>{7})(?:\s|$)/m;

export async function mergeWithSpilloverRecovery(
  s: Services,
  base: Revision,
  delta: Revision,
  onto: Revision,
  context: MergeContext,
  signal: AbortSignal,
): Promise<Revision> {
  if (delta.tree === base.tree) return onto;
  if (onto.commit === base.commit && onto.tree === base.tree) return delta;
  const merged = await s.git.merge(base, delta, onto, context.message);
  await s.git.pin(merged.revision);
  if (!merged.conflicts.length) return merged.revision;

  const pack = language(s.spec, s.spec.target.language);
  const lockfileConflicts: string[] = [];
  const remaining = [];
  for (const conflict of merged.conflicts) {
    if (s.reconcile && isLockfile(pack, conflict.path)) {
      lockfileConflicts.push(conflict.path);
    } else {
      remaining.push(conflict);
    }
  }

  let current = merged.revision;
  for (const conflict of remaining) {
    signal.throwIfAborted();
    if (conflict.reason !== 'content' || conflict.markers === undefined || !context.plan) {
      throw new PreimageConflictError(remaining.map(c => c.path));
    }
    const resolveStep = startStep(s.writer, {
      stage: context.stage,
      kind: 'verify-repair',
      name: `conflict:${conflict.path}`,
      unitId: context.unitId,
      taskId: context.taskId,
      base: current,
    });
    try {
      const resolved = await s.git.checkout(current, async cwd => {
        await writeFile(join(cwd, conflict.path), conflict.markers!, 'utf8');
        const finding: Issue = {
          id: `conflict-${hash([conflict.path, current.tree])}`,
          message: `Resolve 3-way merge conflict markers in ${conflict.path} preserving both incoming and existing changes`,
          paths: [conflict.path],
          obligations: [],
          severity: 'major',
        };
        const incomingDiff = await s.git.diff(base, delta, [conflict.path]);
        const { output } = await launchStageAgent(s, {
          step: resolveStep,
          role: 'resolver',
          target: current,
          cwd,
          signal,
          scope: [conflict.path],
          ownedPaths: [conflict.path],
          findings: [finding],
          brief: {
            design: context.plan,
            unit: context.unit,
            job: 'verify',
            contextScope: context.unit ? { kind: 'unit', unitId: context.unit.id } : { kind: 'workspace' },
            evidence: repairEvidence(current.tree, incomingDiff, [{ conflict: conflict.path, reason: conflict.reason }], []),
          },
        });
        const content = await readFile(join(cwd, conflict.path), 'utf8').catch(() => '');
        if (conflictMarkerPattern.test(content)) {
          throw new Error(`Unresolved merge conflict markers remain in ${conflict.path}`);
        }
        const captured = await s.git.captureEdits(cwd, current, [conflict.path], `resolve-conflict:${conflict.path}`);
        await s.git.pin(captured.revision);
        recordCapturedSpillovers(s, resolveStep.id, { unitId: context.unitId, taskId: context.taskId }, captured.extra, output.outOfScopeEdits);
        completeStep(s.writer, resolveStep.id, { result: captured.revision, summary: output.summary });
        return captured.revision;
      });
      current = resolved;
    } catch (error) {
      failStep(s.writer, resolveStep.id, String(error));
      throw error;
    }
  }

  if (lockfileConflicts.length && s.reconcile) {
    const changed = await s.git.changed(onto, current);
    current = await formatAndReconcile(s, current, [...new Set([...changed, ...lockfileConflicts])], `reconcile:${context.message}`, signal, false);
  }

  return current;
}

export async function formatAndReconcile(
  s: Services,
  rev: Revision,
  changedPaths: readonly string[],
  message: string,
  signal: AbortSignal,
  runFormat = true,
  protectedPaths: readonly string[] = [],
): Promise<Revision> {
  if ((!runFormat || !s.format) && !s.reconcile) return rev;
  const formatPaths = protectedPaths.length
    ? changedPaths.filter(file => !protectedPaths.some(guard => pathsOverlap(guard, file)))
    : changedPaths;
  return s.git.checkout(rev, async cwd => {
    if (runFormat && s.format && formatPaths.length) {
      await s.format(cwd, formatPaths, signal);
    }
    if (s.reconcile) {
      await s.reconcile(cwd, changedPaths, signal);
    }
    const captured = await s.git.captureEdits(cwd, rev, ['.'], message);
    if (captured.revision.tree === rev.tree) return rev;
    await s.git.pin(captured.revision);
    return captured.revision;
  });
}

export function recordCapturedSpillovers(
  s: Services,
  stepId: number,
  context: { unitId?: string | null; taskId?: string | null },
  extraPaths: readonly string[],
  declared: readonly { path: string; reason: string }[] | undefined,
) {
  if (!extraPaths.length) return [];
  const reasons = new Map((declared ?? []).map(item => [item.path, item.reason]));
  return recordOutOfScopeEdits(
    s.writer,
    stepId,
    context,
    extraPaths.map(file => ({ path: file, justification: reasons.get(file) ?? null })),
  );
}

function issueToFindingInput(
  finding: Issue,
  status: 'open' | 'deferred' = 'open',
): RecordFindingInput {
  return {
    code: finding.rawId ?? finding.id,
    severity: finding.severity ?? null,
    category: finding.category ?? null,
    repairGroup: finding.repairGroup ?? null,
    message: finding.message,
    paths: finding.paths,
    obligations: finding.obligations,
    test: finding.test ?? null,
    status,
    deferredToStage: finding.deferredToStage ?? null,
  };
}

function touchesProtected(changed: readonly string[], protectedPaths: readonly string[]): string | undefined {
  if (!protectedPaths.length) return undefined;
  return changed.find(file => protectedPaths.some(guard => pathsOverlap(guard, file)));
}

export interface VerifyCycleOptions {
  readonly stage: number;
  readonly scope: Verification['scope'];
  readonly name: string;
  readonly base: Revision;
  readonly subject: Revision;
  readonly plan: Plan;
  readonly unit?: Unit;
  readonly units?: readonly Unit[];
  readonly maxRounds: number;
  readonly maxParallelRepairs?: number;
  readonly requiredTests?: readonly TestIdentity[];
  readonly protectedPaths?: readonly string[];
  readonly priority?: number;
}

export interface VerifyCycleResult {
  readonly passed: boolean;
  readonly revision: Revision;
  readonly gates: readonly Gate[];
  readonly advisoryFindings: readonly Issue[];
  readonly openFindings: readonly Issue[];
  readonly rounds: number;
}

async function runDeterministicGates(
  s: Services,
  rev: Revision,
  options: VerifyCycleOptions,
  signal: AbortSignal,
): Promise<Gate[]> {
  return s.git.checkout(rev, cwd => s.pool.run(
    options.priority ?? 0,
    () => s.verify({
      cwd,
      sourceRoot: s.source.root,
      baseline: s.baseline,
      stage: options.stage,
      signal,
      scope: options.scope,
      unit: options.unit,
      units: options.units ?? options.plan.units,
      tree: rev.tree,
      profile: s.writer.profile,
      requiredTests: options.requiredTests,
    }),
    signal,
  ));
}

export async function runVerifyCycle(
  s: Services,
  options: VerifyCycleOptions,
  signal: AbortSignal,
): Promise<VerifyCycleResult> {
  const maxAgents = options.maxParallelRepairs ?? s.spec.verification.maxParallelRepairs;
  const fallbackPaths = options.unit ? [options.unit.root] : ['.'];
  const protectedPaths = options.protectedPaths ?? [];
  let current = options.subject;
  let prefetched: { tree: string; gates: Gate[] } | undefined;
  let protectedViolation: string | undefined;
  const openFindingIds: number[] = [];

  for (let round = 0; round <= options.maxRounds; round++) {
    signal.throwIfAborted();
    if (!prefetched || prefetched.tree !== current.tree) {
      const changed = await s.git.changed(options.base, current);
      const formatted = await formatAndReconcile(
        s,
        current,
        changed.length ? changed : options.scope === 'scaffold' ? ['.'] : [],
        `${options.name}:format:${round}`,
        signal,
        true,
        protectedPaths,
      );
      current = formatted;
    }

    const verifyStep = startStep(s.writer, {
      stage: options.stage,
      kind: 'verify',
      name: `${options.name}:verify`,
      unitId: options.unit?.id ?? null,
      base: current,
    });

    let rawGates: Gate[];
    try {
      rawGates = prefetched && prefetched.tree === current.tree
        ? prefetched.gates
        : await runDeterministicGates(s, current, options, signal);
      prefetched = undefined;
    } catch (error) {
      failStep(s.writer, verifyStep.id, String(error), { result: current });
      throw error;
    }

    const classified = classifyGates(rawGates, options.scope, options.stage, {
      subject: current.tree,
      fallbackPaths,
      fallbackId: `${options.name.replaceAll(/[^a-zA-Z0-9_.-]/g, '-')}-round-${round + 1}`,
    });

    recordGateRuns(s.writer, verifyStep.id, options.scope, classified.gates, options.unit?.id ?? null);
    if (classified.advisoryFindings.length) {
      recordFindings(
        s.writer,
        verifyStep.id,
        { unitId: options.unit?.id ?? null },
        classified.advisoryFindings.map(item => issueToFindingInput(item, 'deferred')),
      );
    }

    if (classified.passed) {
      if (openFindingIds.length) {
        updateFindingsStatus(s.writer, openFindingIds, 'repaired', { resolvedStepId: verifyStep.id });
      }
      completeStep(s.writer, verifyStep.id, { result: current, summary: 'Verification passed' });
      return {
        passed: true,
        revision: current,
        gates: classified.gates,
        advisoryFindings: classified.advisoryFindings,
        openFindings: [],
        rounds: round,
      };
    }

    const recorded = recordFindings(
      s.writer,
      verifyStep.id,
      { unitId: options.unit?.id ?? null },
      classified.hardFindings.map(item => issueToFindingInput(item, 'open')),
    );
    openFindingIds.push(...recorded.map(item => item.id));
    const diagnostics = gateDiagnostics(classified.hard);

    if (round >= options.maxRounds) {
      if (s.spec.verification.escalationPolicy === 'pause') {
        pauseStep(s.writer, verifyStep.id, { result: current, error: diagnostics });
        if (options.unit) {
          updateUnitState(s.writer, options.unit.id, { phase: 'paused', current });
        }
        throw new VerificationBudgetPausedError(
          options.scope,
          options.unit?.id ?? null,
          round,
          classified.hardFindings.length,
          diagnostics,
        );
      }
      completeStep(s.writer, verifyStep.id, { result: current, summary: diagnostics, outcome: 'escalated' });
      return {
        passed: false,
        revision: current,
        gates: classified.gates,
        advisoryFindings: classified.advisoryFindings,
        openFindings: classified.hardFindings,
        rounds: round,
      };
    }

    failStep(s.writer, verifyStep.id, diagnostics, { result: current });
    if (options.unit) {
      updateUnitState(s.writer, options.unit.id, { verifyRepairs: round + 1, current });
    }

    const prevPassing = new Set(classified.gates.filter(g => g.passed).map(g => g.name));
    const clusters = partitionFindings(classified.hardFindings, maxAgents);
    const preMerge = current;
    const priorViolation = protectedViolation;
    protectedViolation = undefined;

    const branches: { cluster: RepairCluster; revision: Revision }[] = [];
    await runGraph(
      `${options.name}:verify-repairs:${round + 1}`,
      clusters.map(cluster => step<Services>({
        id: `verify-repair-${cluster.id}`,
        run: async ctx => {
          const lockOwner = `verify-repair:${options.name}:${round + 1}:${cluster.id}`;
          await s.locks.acquire(lockOwner, cluster.paths, ctx.signal);
          try {
            const repairStep = startStep(s.writer, {
              stage: options.stage,
              kind: 'verify-repair',
              name: `${options.name}:repair:${cluster.id}`,
              unitId: options.unit?.id ?? null,
              base: preMerge,
            });
            try {
              const branch = await s.git.checkout(preMerge, async cwd => {
                const observations = [...new Set(cluster.findings.map(f => classified.observation(f.id)))];
                const patch = await s.git.diff(options.base, preMerge, cluster.paths);
                const { output } = await launchStageAgent(s, {
                  step: repairStep,
                  role: 'resolver',
                  target: preMerge,
                  cwd,
                  signal: ctx.signal,
                  scope: cluster.paths,
                  ownedPaths: cluster.paths,
                  findings: cluster.findings,
                  ...(priorViolation ? { previous: { error: priorViolation } } : {}),
                  brief: {
                    design: options.plan,
                    unit: options.unit,
                    job: 'verify',
                    contextScope: options.unit ? { kind: 'unit', unitId: options.unit.id } : { kind: 'workspace' },
                    priority: options.priority,
                    evidence: repairEvidence(preMerge.tree, patch, observations, protectedPaths),
                  },
                });
                const captured = await s.git.captureEdits(cwd, preMerge, cluster.paths, `${options.name}:repair:${cluster.id}`);
                const violated = touchesProtected(captured.changed, protectedPaths);
                if (violated) {
                  const message = `Cannot modify protected path: ${violated}`;
                  protectedViolation = message;
                  failStep(s.writer, repairStep.id, message, { result: preMerge });
                  return { cluster, revision: preMerge };
                }
                await s.git.pin(captured.revision);
                recordCapturedSpillovers(s, repairStep.id, { unitId: options.unit?.id ?? null }, captured.extra, output.outOfScopeEdits);
                completeStep(s.writer, repairStep.id, { result: captured.revision, summary: output.summary });
                return { cluster, revision: captured.revision };
              });
              branches.push(branch);
            } catch (error) {
              failStep(s.writer, repairStep.id, String(error));
              throw error;
            }
          } finally {
            s.locks.release(lockOwner);
          }
        },
      })),
      s,
      signal,
      true,
    );

    const changedBranches = branches.filter(branch => branch.revision.tree !== preMerge.tree);
    if (!changedBranches.length) continue;

    let combined = preMerge;
    for (const branch of changedBranches) {
      combined = await mergeWithSpilloverRecovery(
        s,
        preMerge,
        branch.revision,
        combined,
        {
          stage: options.stage,
          unitId: options.unit?.id ?? null,
          plan: options.plan,
          unit: options.unit,
          message: `${options.name}:merge:${round + 1}:${branch.cluster.id}`,
        },
        signal,
      );
    }

    if (changedBranches.length > 1 && prevPassing.size > 0) {
      const combinedChanged = await s.git.changed(options.base, combined);
      combined = await formatAndReconcile(
        s,
        combined,
        combinedChanged,
        `${options.name}:format-merge:${round + 1}`,
        signal,
        true,
        protectedPaths,
      );
      const combinedGates = await runDeterministicGates(s, combined, options, signal);
      const regressed = combinedGates.some(g => !g.passed && prevPassing.has(g.name));
      if (!regressed) {
        prefetched = { tree: combined.tree, gates: combinedGates };
        current = combined;
      } else {
        let kept = preMerge;
        for (const branch of changedBranches) {
          const branchChanged = await s.git.changed(options.base, branch.revision);
          const formattedBranch = await formatAndReconcile(
            s,
            branch.revision,
            branchChanged,
            `${options.name}:format-branch:${round + 1}:${branch.cluster.id}`,
            signal,
            true,
            protectedPaths,
          );
          const branchGates = await runDeterministicGates(s, formattedBranch, options, signal);
          const branchRegressed = branchGates.some(g => !g.passed && prevPassing.has(g.name));
          if (!branchRegressed) {
            kept = await mergeWithSpilloverRecovery(
              s,
              preMerge,
              formattedBranch,
              kept,
              {
                stage: options.stage,
                unitId: options.unit?.id ?? null,
                plan: options.plan,
                unit: options.unit,
                message: `${options.name}:keep:${round + 1}:${branch.cluster.id}`,
              },
              signal,
            );
          }
        }
        current = kept;
      }
    } else {
      current = combined;
    }
  }

  return {
    passed: false,
    revision: current,
    gates: [],
    advisoryFindings: [],
    openFindings: [],
    rounds: options.maxRounds,
  };
}

interface ParityShard {
  readonly key: string;
  readonly files: readonly string[];
  readonly obligations: readonly string[];
  readonly entries: string;
  readonly changes: readonly ParityChange[];
}

function buildParityShards(
  keyPrefix: string,
  files: readonly string[],
  entries: ReadonlyMap<string, Entry>,
  obligations: readonly string[],
): ParityShard[] {
  const sortedFiles = [...new Set(files)].sort();
  if (!sortedFiles.length) return [];
  const rawShards: { key: string; files: string[] }[] = [];
  let bytes = 0;
  for (const file of sortedFiles) {
    const entry = JSON.stringify([file, entries.get(file) ?? null]);
    const size = Buffer.byteLength(entry) + Buffer.byteLength(file) + 16;
    let shard = rawShards.at(-1);
    if (!shard || shard.files.length >= 128 || bytes + size > 60 * 1024) {
      shard = {
        key: rawShards.length ? `${keyPrefix}:${rawShards.length + 1}` : keyPrefix,
        files: [],
      };
      rawShards.push(shard);
      bytes = 0;
    }
    bytes += size;
    shard.files.push(file);
  }
  return rawShards.map((shard, index) => ({
    key: shard.key,
    files: shard.files,
    obligations: index === 0 ? [...new Set(obligations)].sort() : [],
    entries: JSON.stringify(shard.files.map(file => [file, entries.get(file) ?? null])),
    changes: [],
  }));
}

export interface ParityCycleOptions {
  readonly stage: number;
  readonly scope: 'unit' | 'workspace';
  readonly name: string;
  readonly base: Revision;
  readonly subject: Revision;
  readonly plan: Plan;
  readonly unit?: Unit;
  readonly maxRounds: number;
  readonly maxParallelRepairs?: number;
  readonly maxVerifyRepairs?: number;
  readonly files?: readonly string[];
  readonly obligations?: readonly string[];
  readonly requiredTests?: readonly TestIdentity[];
  readonly protectedPaths?: readonly string[];
  readonly priority?: number;
  readonly verifyScope?: Verification['scope'];
}

export interface ParityCycleResult {
  readonly passed: boolean;
  readonly revision: Revision;
  readonly openFindings: readonly Issue[];
  readonly deferredFindings: readonly Issue[];
  readonly rounds: number;
}

export async function runParityCycle(
  s: Services,
  options: ParityCycleOptions,
  signal: AbortSignal,
): Promise<ParityCycleResult> {
  const maxAgents = options.maxParallelRepairs ?? s.spec.verification.maxParallelRepairs;
  const protectedPaths = options.protectedPaths ?? [];
  let current = options.subject;
  let protectedViolation: string | undefined;
  const recordedFindingIds: number[] = [];

  async function runAudit(rev: Revision, round: number) {
    const entries = await s.git.entries(rev);
    const pendingSpillovers = listOutOfScopeEdits(s.writer.db, {
      generation: s.writer.generation,
      ...(options.unit ? { unitId: options.unit.id } : {}),
      status: 'pending',
    });
    const openDebt = listOpenFindings(s.writer.db, {
      generation: s.writer.generation,
      ...(options.unit ? { unitId: options.unit.id } : {}),
    });

    let targetFiles: string[];
    let targetObligations: string[];
    if (options.files?.length) {
      targetFiles = [...new Set([...options.files, ...pendingSpillovers.map(e => e.path)])];
    } else if (options.unit) {
      const root = options.unit.root;
      targetFiles = [...new Set([
        ...[...entries.keys()].filter(file => pathsOverlap(root, file)),
        ...options.unit.tasks.flatMap(t => t.paths),
        ...pendingSpillovers.map(e => e.path),
      ])];
    } else {
      targetFiles = [...entries.keys()];
    }

    if (options.obligations) {
      targetObligations = [...options.obligations];
    } else if (options.unit) {
      targetObligations = [...new Set(options.unit.tasks.flatMap(t => t.obligations))];
    } else {
      targetObligations = options.plan.obligations.map(o => o.id);
    }

    const shards = buildParityShards(
      options.unit ? `unit:${options.unit.id}` : 'workspace',
      targetFiles.length ? targetFiles : ['.'],
      entries,
      targetObligations,
    );

    const actionable: Issue[] = [];
    const deferred: Issue[] = [];
    const seen = new Set<string>();
    const stepIds: number[] = [];

    const debtIssues: Issue[] = openDebt.map(item => ({
      id: `debt-${item.id}`,
      rawId: item.code,
      message: item.message,
      paths: item.paths.length ? item.paths : [options.unit?.root ?? '.'],
      obligations: item.obligations,
      severity: item.severity ?? undefined,
      category: item.category ?? undefined,
      repairGroup: item.repairGroup ?? undefined,
    }));

    await runGraph(
      `${options.name}:parity-audits:${round + 1}`,
      shards.map(shard => step<Services>({
        id: `parity-audit-${shard.key}`,
        run: async ctx => {
          const auditStep = startStep(s.writer, {
            stage: options.stage,
            kind: 'parity-audit',
            name: `${options.name}:parity:${shard.key}`,
            unitId: options.unit?.id ?? null,
            base: rev,
          });
          stepIds.push(auditStep.id);
          try {
            await s.git.checkout(rev, async cwd => {
              const selection = options.unit
                ? reviewSelection([options.unit], {
                    shard: shard.key,
                    ...(pendingSpillovers.length
                      ? { reason: `Pending out-of-scope edits: ${pendingSpillovers.map(e => `${e.path} (${e.justification ?? 'no justification'})`).join('; ')}` }
                      : {}),
                  })
                : {
                    paths: shard.files,
                    obligations: shard.obligations,
                    affected: shard.obligations,
                    details: { shard: shard.key },
                  };
              const { output } = await launchStageAgent(s, {
                step: auditStep,
                role: 'auditor',
                target: rev,
                cwd,
                signal: ctx.signal,
                scope: shard.files,
                findings: debtIssues,
                brief: {
                  design: options.plan,
                  unit: options.unit,
                  job: 'parity',
                  contextScope: options.unit ? { kind: 'unit', unitId: options.unit.id } : { kind: 'workspace' },
                  priority: options.priority,
                  selection,
                  evidence: parityEvidence(rev.tree, shard.entries, shard.changes),
                },
                validate: output => validateCitationLines(cwd, output),
              });
              const after = await s.git.snapshot(cwd, rev, [], `check read-only parity ${shard.key}`);
              if (after.tree !== rev.tree) {
                throw new Error(`Parity auditor modified target on ${shard.key}`);
              }
              if (output.spilloverReview?.length) {
                reviewOutOfScopeEdits(
                  s.writer,
                  output.spilloverReview.map(review => ({
                    path: review.path,
                    unitId: options.unit?.id ?? null,
                    status: review.approved ? 'confirmed' : 'rejected',
                    note: review.note ?? null,
                  })),
                );
              }
              const shardActionable: Issue[] = [];
              for (const finding of output.findings) {
                if (isDeferredFinding(finding, options.stage)) {
                  deferred.push(finding);
                  continue;
                }
                if (finding.severity === 'info') continue;
                shardActionable.push(finding);
              }
              if (output.status === 'failed' && !shardActionable.length) {
                shardActionable.push({
                  id: `parity-failed-${hash([shard.key, round])}`,
                  message: output.summary || `Parity audit failed on ${shard.key}`,
                  paths: [...shard.files],
                  obligations: [...shard.obligations],
                  severity: 'major',
                });
              }
              for (const item of shardActionable) {
                const dedupKey = `${item.id}\u0000${[...item.paths].sort().join(',')}`;
                if (!seen.has(dedupKey)) {
                  seen.add(dedupKey);
                  actionable.push(item);
                }
              }
              completeStep(s.writer, auditStep.id, { result: rev, summary: output.summary });
            });
          } catch (error) {
            failStep(s.writer, auditStep.id, String(error), { result: rev });
            throw error;
          }
        },
      })),
      s,
      signal,
      true,
    );

    return { actionable, deferred, lastStepId: stepIds.at(-1) };
  }

  for (let round = 0; round <= options.maxRounds; round++) {
    signal.throwIfAborted();
    const audit = await runAudit(current, round);

    if (audit.deferred.length && audit.lastStepId !== undefined) {
      recordFindings(
        s.writer,
        audit.lastStepId,
        { unitId: options.unit?.id ?? null },
        audit.deferred.map(item => issueToFindingInput(item, 'deferred')),
      );
    }

    if (!audit.actionable.length) {
      if (recordedFindingIds.length) {
        updateFindingsStatus(s.writer, recordedFindingIds, 'confirmed', { resolvedStepId: audit.lastStepId ?? null });
      }
      return {
        passed: true,
        revision: current,
        openFindings: [],
        deferredFindings: audit.deferred,
        rounds: round,
      };
    }

    if (audit.lastStepId !== undefined) {
      const inserted = recordFindings(
        s.writer,
        audit.lastStepId,
        { unitId: options.unit?.id ?? null },
        audit.actionable.map(item => issueToFindingInput(item, 'open')),
      );
      recordedFindingIds.push(...inserted.map(item => item.id));
    }

    if (round >= options.maxRounds) {
      if (s.spec.verification.escalationPolicy === 'pause') {
        if (options.unit) {
          updateUnitState(s.writer, options.unit.id, { phase: 'paused', current });
        }
        throw new ParityBudgetPausedError(
          options.scope,
          options.unit?.id ?? null,
          round,
          audit.actionable.length,
          audit.actionable.map(f => f.message).join('; '),
        );
      }
      return {
        passed: false,
        revision: current,
        openFindings: audit.actionable,
        deferredFindings: audit.deferred,
        rounds: round,
      };
    }

    if (options.unit) {
      updateUnitState(s.writer, options.unit.id, { parityRounds: round + 1, current });
    }

    const clusters = partitionFindings(audit.actionable, maxAgents);
    const preMerge = current;
    const priorViolation = protectedViolation;
    protectedViolation = undefined;

    const branches: { cluster: RepairCluster; revision: Revision }[] = [];
    await runGraph(
      `${options.name}:parity-repairs:${round + 1}`,
      clusters.map(cluster => step<Services>({
        id: `parity-repair-${cluster.id}`,
        run: async ctx => {
          const lockOwner = `parity-repair:${options.name}:${round + 1}:${cluster.id}`;
          await s.locks.acquire(lockOwner, cluster.paths, ctx.signal);
          try {
            const repairStep = startStep(s.writer, {
              stage: options.stage,
              kind: 'parity-repair',
              name: `${options.name}:parity-repair:${cluster.id}`,
              unitId: options.unit?.id ?? null,
              base: preMerge,
            });
            try {
              const branch = await s.git.checkout(preMerge, async cwd => {
                const patch = await s.git.diff(options.base, preMerge, cluster.paths);
                const { output } = await launchStageAgent(s, {
                  step: repairStep,
                  role: 'resolver',
                  target: preMerge,
                  cwd,
                  signal: ctx.signal,
                  scope: cluster.paths,
                  ownedPaths: cluster.paths,
                  findings: cluster.findings,
                  ...(priorViolation ? { previous: { error: priorViolation } } : {}),
                  brief: {
                    design: options.plan,
                    unit: options.unit,
                    job: 'parity',
                    contextScope: options.unit ? { kind: 'unit', unitId: options.unit.id } : { kind: 'workspace' },
                    priority: options.priority,
                    evidence: repairEvidence(preMerge.tree, patch, cluster.findings.map(f => ({
                      id: f.id,
                      message: f.message,
                      paths: f.paths,
                      repairGroup: f.repairGroup,
                    })), protectedPaths),
                  },
                });
                const captured = await s.git.captureEdits(cwd, preMerge, cluster.paths, `${options.name}:parity-repair:${cluster.id}`);
                const violated = touchesProtected(captured.changed, protectedPaths);
                if (violated) {
                  const message = `Cannot modify protected path: ${violated}`;
                  protectedViolation = message;
                  failStep(s.writer, repairStep.id, message, { result: preMerge });
                  return { cluster, revision: preMerge };
                }
                await s.git.pin(captured.revision);
                recordCapturedSpillovers(s, repairStep.id, { unitId: options.unit?.id ?? null }, captured.extra, output.outOfScopeEdits);
                completeStep(s.writer, repairStep.id, { result: captured.revision, summary: output.summary });
                return { cluster, revision: captured.revision };
              });
              branches.push(branch);
            } catch (error) {
              failStep(s.writer, repairStep.id, String(error));
              throw error;
            }
          } finally {
            s.locks.release(lockOwner);
          }
        },
      })),
      s,
      signal,
      true,
    );

    let merged = preMerge;
    for (const branch of branches) {
      if (branch.revision.tree === preMerge.tree) continue;
      merged = await mergeWithSpilloverRecovery(
        s,
        preMerge,
        branch.revision,
        merged,
        {
          stage: options.stage,
          unitId: options.unit?.id ?? null,
          plan: options.plan,
          unit: options.unit,
          message: `${options.name}:parity-merge:${round + 1}:${branch.cluster.id}`,
        },
        signal,
      );
    }

    if (recordedFindingIds.length) {
      updateFindingsStatus(s.writer, recordedFindingIds, 'repaired');
    }

    const verifyResult = await runVerifyCycle(
      s,
      {
        stage: options.stage,
        scope: options.verifyScope ?? (options.scope === 'unit' ? 'unit' : 'workspace'),
        name: `${options.name}:parity-recheck:${round + 1}`,
        base: options.base,
        subject: merged,
        plan: options.plan,
        unit: options.unit,
        maxRounds: options.maxVerifyRepairs ?? s.spec.verification.maxUnitVerifyRepairs,
        maxParallelRepairs: maxAgents,
        requiredTests: options.requiredTests,
        protectedPaths,
        priority: options.priority,
      },
      signal,
    );
    current = verifyResult.revision;
    if (!verifyResult.passed) {
      return {
        passed: false,
        revision: current,
        openFindings: [...audit.actionable, ...verifyResult.openFindings],
        deferredFindings: audit.deferred,
        rounds: round,
      };
    }
  }

  return {
    passed: false,
    revision: current,
    openFindings: [],
    deferredFindings: [],
    rounds: options.maxRounds,
  };
}
