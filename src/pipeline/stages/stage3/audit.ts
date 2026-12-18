import { basename } from 'node:path';
import {
  STAGE3_MAX_DYNAMIC_BYTES, auditorReportsNoBlockers, usableAuditOutput,
  type AuditorOutput, type DiagnosticPack, type TaskContextPacket,
} from '../../../agents/index.js';
import type { Stage3SchedulePriorities } from '../../../analysis/index.js';
import { isBlockingFinding } from '../../../policy/repair.js';
import type { CompilationUnitSpec, FrozenPlan, GateFinding, GateResult, ObligationRecord, TaskSpec } from '../../../spec/index.js';
import { bestEffortObservability } from '../../../util/error-policy.js';
import {
  enforcePositiveEvidence, filterCausalReauditFindings, reconcileAuditVerdicts,
  routeAuditFindings, runRecordedGateExecution, taskVerificationScope, verifyPlaceholderWitnesses,
  withVerificationTree, workspaceTreeGuard, type ChangedDiffInfo, type UnitAuditShard,
} from '../../../verification/index.js';
import { auditorOutputToGateResult } from '../../../verification/workspace/diagnostics.js';
import type { CandidateWorkspace } from '../../../workspace/index.js';
import { matchPathToCompilationUnit } from '../../../workspace/paths.js';
import type { UnitAuditSweepContext, UnitTargetContext } from '../../runtime/capabilities.js';
import { launchStageAgent, runWithSpan } from '../../runtime/context.js';
import { runStage3FanOut, type Stage3WorkerPool } from './ready-units.js';
import { buildUnitStructuralGuidance, candidateTextReadOptions } from './shared.js';

export async function readAuditFile(
  ctx: UnitTargetContext, plan: FrozenPlan, unit: CompilationUnitSpec, candidate: CandidateWorkspace, path: string,
) {
  if (matchPathToCompilationUnit(path, plan.units)?.id !== unit.id || ctx.languagePack.manifestNames.includes(basename(path))) return;
  return candidate.read(path, 'pure', candidateTextReadOptions(ctx, path));
}

export const NON_CODE_AUDIT_CATEGORIES: ReadonlySet<string> = new Set([
  'audit-error', 'semantic-audit-incomplete-coverage', 'semantic-audit-empty-coverage', 'semantic-audit-not-checked',
]);

export interface AuditAdmission {
  readonly workerPool: Stage3WorkerPool;
  readonly schedulePriorities: Stage3SchedulePriorities;
  readonly releaseSlot: () => void;
}

interface AuditSubject {
  readonly unit: CompilationUnitSpec;
  readonly plan: FrozenPlan;
  readonly worktreePath: string;
  readonly treeOid: string;
  readonly generation: number;
  readonly attempt: number;
  readonly changes?: ChangedDiffInfo;
}

interface Assignment {
  readonly gateName: string;
  readonly files: readonly string[];
  readonly assigned: readonly GateFinding[];
  readonly obligations: readonly ObligationRecord[];
}

interface TaskAudit extends Assignment {
  readonly task: TaskSpec;
  readonly verificationTreeOid: string;
  readonly context: Pick<TaskContextPacket, 'sourceFiles' | 'sourceCoverage' | 'requiredSections' | 'extraSections'>;
  readonly diagnosticPack?: DiagnosticPack;
}

export interface UnitAudit extends Assignment {
  readonly shard: UnitAuditShard;
  readonly scope: string;
  readonly deferred: Readonly<Record<string, string>>;
}

async function prepareAudit(ctx: UnitAuditSweepContext, subject: AuditSubject, job: TaskAudit | UnitAudit) {
  ctx.signal?.throwIfAborted();
  const started = Date.now();
  const { unit, treeOid, changes } = subject;
  const { files, assigned, obligations } = job;
  const task = 'task' in job ? job : undefined;
  const sections: Record<string, string> = task ? { 'Tree OID': treeOid, ...task.context.requiredSections } : {};
  if (files.length) {
    sections[`Required ${task ? 'Task' : 'Unit'} Coverage`] = [
      'Inspect these files on the pinned tree and list each in `coverage.checkedFiles`:',
      ...files.map(path => `- \`${path}\``),
    ].join('\n');
  }
  if (task && obligations.length) {
    sections['Tracked Placeholder Obligations'] = [
      'For each verified implementation, return a `placeholderWitnesses` entry with its exact `obligationId` and a changed `targetPath` also in `coverage.checkedFiles`. Do not attest to a placeholder that still lacks its implementation.',
      ...obligations.map(item => `- ${JSON.stringify(item.id)}: ${item.subject}`),
    ].join('\n');
  }
  if (changes) {
    sections[`${task ? 'Task' : 'Unit'} Re-Audit Scope`] =
      'Re-audit the frozen finding queue F_0. Return one verdict per assigned ID citing an exact checked repair file. For a newly introduced regression, set `causedByChange` to the exact changed target `filePath` and, when available, the new-side changed `line`. Do not report unrelated observations.';
  }
  if (assigned.length) {
    sections[`Prior ${task ? 'Task' : 'Unit Gate'} Audit Findings (Frozen Queue F_0)`] =
      assigned.map(f => `- ${JSON.stringify(f)}`).join('\n');
  }
  const prompt = await ctx.promptAssembler.assemble({
    role: 'auditor', auditProfile: task ? 'task' : 'unit', unitId: unit.id,
    jobDirectives: 'scope' in job ? { 'Unit Gate Scope': job.scope } : undefined,
    maxDynamicBytes: task ? STAGE3_MAX_DYNAMIC_BYTES : undefined,
    diagnosticPack: task?.diagnosticPack,
    taskContext: {
      ...task?.context, task: task?.task, obligations: task ? undefined : obligations,
      targetFiles: task || files.length ? files : [unit.targetPath],
      requiredSections: sections,
      extraSections: { ...task?.context.extraSections, ...buildUnitStructuralGuidance(unit) },
    },
  });
  return { job, started, prompt };
}

function evaluateAudit(subject: AuditSubject, job: TaskAudit | UnitAudit, output: AuditorOutput, durationMs: number) {
  const { unit, plan, changes, treeOid, generation } = subject;
  const { gateName, assigned, files } = job;
  const task = 'task' in job;
  const { inUnitFindings, outOfUnitFindings } = task ? { inUnitFindings: output.findings, outOfUnitFindings: [] }
    : routeAuditFindings(output.findings, unit.targetPath, plan.units);
  const reported = changes ? filterCausalReauditFindings(
    inUnitFindings, new Set(assigned.map(f => f.id)), changes.changedFiles, changes,
  ).retainedFindings : inUnitFindings;
  const { findings, error } = reconcileAuditVerdicts(assigned, reported, output, files);
  const request = error ? undefined : output.apiChangeRequest;
  if (error || (task && request)) {
    findings.push({
      id: `${gateName}:${task ? 'pending' : 'error'}`, severity: 'critical', category: 'audit-error',
      message: error ?? `Pending API change: ${request!.reason}`,
    });
  }
  const evidence: Record<string, unknown> = {};
  const discharged: string[] = [];
  if (task) {
    const eligible = !request && !findings.some(isBlockingFinding);
    const proof = verifyPlaceholderWitnesses(job.obligations, new Set(files), eligible ? output : undefined);
    findings.push(...proof.findings);
    if (!proof.findings.length && proof.witnesses.length) {
      evidence['placeholderWitnesses'] = proof.witnesses;
      discharged.push(...proof.witnesses.map(w => w.obligationId));
    }
  } else {
    const deferred = Object.keys(job.deferred);
    const missed = deferred.filter(file => !output.coverage.checkedFiles.includes(file));
    if (missed.length) {
      findings.push({
        id: `positive-evidence:audit-incomplete-shard-coverage:${gateName}`,
        category: 'semantic-audit-incomplete-coverage', severity: 'critical',
        message: `Auditor did not report exact coverage for deferred task file(s): ${missed.join(', ')}`,
      });
    } else if (deferred.length) {
      evidence['deferredCoverage'] = job.deferred;
      evidence['deferredCoverageGeneration'] = generation;
    }
    if (!request && !findings.some(isBlockingFinding) && !auditorReportsNoBlockers({ ...output, findings })) findings.push({
      id: `${gateName}:error`, category: 'audit-error', severity: 'critical',
      message: `Audit failed without a blocking finding: ${output.summary}`,
    });
  }
  const raw = auditorOutputToGateResult(gateName, task ? 1 : 2, treeOid, durationMs, { ...output, findings });
  const gate = enforcePositiveEvidence(raw, { expectedTreeOid: treeOid, expectedCheckedFiles: files });
  evidence['status'] = gate.passed ? 'passed' : 'failed';
  const blocking = gate.findings.filter(isBlockingFinding);
  const facts = { request, error, discharged, outOfUnitFindings, checkedFiles: output.coverage.checkedFiles, blocking };
  return { gate: { ...gate, evidence: { ...gate.evidence, ...evidence } }, facts };
}

type RetryCause = 'schema' | 'semantic' | 'evidence';

async function readAudit(
  ctx: UnitAuditSweepContext, subject: AuditSubject, prepared: Awaited<ReturnType<typeof prepareAudit>>,
  retryCause?: RetryCause,
) {
  const { job, prompt } = prepared;
  const { unit, treeOid, generation, worktreePath } = subject;
  const { gateName } = job;
  const taskId = 'task' in job ? job.task.id : undefined;
  const verificationTreeOid = 'task' in job ? job.verificationTreeOid : undefined;
  const subjectTree = verificationTreeOid ?? treeOid;
  const started = retryCause && !taskId ? Date.now() : prepared.started;
  const scope = taskId ? taskVerificationScope(ctx, unit.id, taskId) : { stage: 3, kind: 'unit', id: unit.id };
  const guard = workspaceTreeGuard(ctx, { path: worktreePath }, subjectTree);
  return runRecordedGateExecution(ctx, generation, { ...scope, treeOid, verificationTreeOid }, async () => {
    await guard();
    ctx.signal?.throwIfAborted();
    const launched = await launchStageAgent(ctx, {
      role: 'auditor', stage: 3, generation, scope: taskId ? 'task-audit' : gateName,
      prompt, subjectTree, workspace: worktreePath, taskId, unitId: unit.id, retryCause,
      attempt: subject.attempt + (retryCause && !taskId ? 1 : 0),
    });
    await guard(gateName);
    const durationMs = Date.now() - started;
    const output = usableAuditOutput(launched);
    const evaluated = output && evaluateAudit(subject, job, output, durationMs);
    let retry: RetryCause | undefined;
    let results: GateResult[];
    if (evaluated) {
      results = [withVerificationTree(evaluated.gate, verificationTreeOid)];
      const { blocking } = evaluated.facts;
      if (!taskId && blocking.length && blocking.every(f => NON_CODE_AUDIT_CATEGORIES.has(f.category))) retry = 'evidence';
    } else {
      const message = launched.ok ? 'missing evidence' : `${launched.errorKind}: ${launched.error}`;
      if (!launched.ok && (launched.errorKind === 'schema' || (!taskId && launched.errorKind === 'semantic'))) retry = launched.errorKind;
      if (taskId && (!retry || retryCause)) {
        throw new Error(`Task "${taskId}" auditor infrastructure failure on ${subjectTree}: ${message}`);
      }
      results = 'shard' in job ? [{
        gateName, tier: 2, treeOid, durationMs, passed: false, evidence: { gateKind: 'semantic-audit', status: 'failed' },
        findings: [{ id: `${gateName}:error`, severity: 'critical', category: 'audit-error', message, filePath: job.shard.files[0] }],
      }] : [];
    }
    return { results, passed: evaluated?.gate.passed ?? false, review: evaluated?.facts, retry };
  });
}

/** Task readers already hold their slot. Each unit batch, including retries, needs fresh Cadre admission. */
export async function runStage3Audits(
  ctx: UnitAuditSweepContext, subject: AuditSubject,
  batch: TaskAudit | (AuditAdmission & { jobs: readonly UnitAudit[]; parentSpanId: string }),
) {
  const { unit, attempt } = subject;
  const jobs = 'jobs' in batch ? batch.jobs : [batch];
  const prepared = await Promise.all(jobs.map(job => prepareAudit(ctx, subject, job)));
  const results = new Map<number, Awaited<ReturnType<typeof readAudit>>>();
  const run = async (indices: number[], retry: boolean) => {
    const read = (i: number, signal?: AbortSignal) =>
      readAudit(signal ? { ...ctx, signal } : ctx, subject, prepared[i]!, results.get(i)?.retry);
    if ('task' in batch) {
      try {
        results.set(0, await read(0));
      } catch (error) {
        const taskId = batch.task.id;
        await bestEffortObservability(`pin unverified task "${taskId}" after auditor failure`,
          () => ctx.gitRepo.pinAttemptTree(ctx.ledger, taskId, subject.treeOid), ctx.logger);
        throw error;
      }
      return;
    }
    const ordinal = attempt + Number(retry);
    const readers = await runStage3FanOut(
      indices.map(i => ({ key: `audit-${batch.jobs[i]!.shard.shardIndex}`, payload: i })),
      (i, signal) => {
        const { label, shardIndex, totalShards } = batch.jobs[i]!.shard;
        return runWithSpan(ctx, {
          stage: 3, kind: 'unit-audit-shard', parentSpanId: batch.parentSpanId || undefined,
          unitId: unit.id, label: `Audit shard ${label}: ${unit.id}`,
          meta: { shardIndex, totalShards, attempt: ordinal, retry },
        }, () => read(i, signal));
      }, {
        flowName: `Unit "${unit.id}" audit sweep ${attempt}`, signal: ctx.signal,
        admission: {
          workerPool: batch.workerPool,
          getPriority: i => {
            // Yield inside Cadre's frontier batch, before any reader acquires the slot.
            if (!retry && i === 0) batch.releaseSlot();
            const { shardIndex } = batch.jobs[i]!.shard;
            return batch.schedulePriorities.getUnitGatePriority(unit.id, `audit:${ordinal}:${shardIndex}${retry ? ':retry' : ''}`);
          },
        },
      },
    );
    for (const i of indices) results.set(i, readers.get(i)!);
  };
  await run([...jobs.keys()], false);
  const retry = [...results.keys()].filter(i => results.get(i)!.retry);
  if (retry.length && ('task' in batch || attempt === 1)) {
    ctx.signal?.throwIfAborted();
    const failed = retry.map(i => `${jobs[i]!.gateName} (${results.get(i)!.retry})`);
    const tree = 'task' in batch ? batch.verificationTreeOid : subject.treeOid;
    ctx.logger.warn(`Retrying ${failed.join(', ')} once on ${tree} without invoking resolver`);
    await run(retry, true);
  }
  return [...results.values()];
}
