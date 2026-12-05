/**
 * Parity result inspection/rehydration, remediation context builders,
 * retry target recording, and terminal exhaustion handling.
 */

import { join } from 'node:path';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import type {
  AgentResult,
  MigrationTask,
  RemediationContext,
} from '../../agents/types.js';
import type {
  MigrationFlowContext,
  ParityResultData,
  RetryTargetDetails,
  TerminalExhaustionDetails,
} from '../context.js';
import { ParityVerifierSchema } from '../../agents/registry.js';
import { parseAamfOutput } from '../../agents/agent-output-schemas.js';
import { normalizeSourcePath } from '../../core/task-projector.js';
import { parseCopilotJsonl } from '../../core/copilot-backend.js';

export class TerminalExhaustionError extends Error {
  constructor(public readonly details: TerminalExhaustionDetails) {
    const locationParts = [
      details.taskId ? `task=${details.taskId}` : undefined,
      details.wave !== undefined ? `wave=${details.wave}` : undefined,
      details.check ? `check=${details.check}` : undefined,
    ].filter((part): part is string => !!part);
    const location = locationParts.length > 0 ? ` (${locationParts.join(', ')})` : '';
    super(`Phase 4 terminal exhaustion: ${details.reasonCode}${location} - ${details.summary}`);
    this.name = 'TerminalExhaustionError';
  }
}

export function normalizeFailureSummary(summary: string): string {
  return summary.replace(/\s+/g, ' ').trim().slice(0, 240);
}

// ─── Remediation & Retry ───────────────────────────────────────────────

export function buildRemediationContext(input: {
  failureKind: string;
  failureSummary: string;
  taskId?: string;
  wave?: number;
  check?: string;
  artifactPaths: string[];
  expectedSuccessCondition: string;
}): RemediationContext {
  return {
    failureKind: input.failureKind,
    failureSummary: normalizeFailureSummary(input.failureSummary),
    failureTarget: { taskId: input.taskId, wave: input.wave, check: input.check },
    artifactPaths: Array.from(new Set(input.artifactPaths.filter(Boolean))),
    expectedSuccessCondition: input.expectedSuccessCondition,
  };
}

function buildUnitContext(
  task: MigrationTask,
  sourceRoot: string | undefined,
  ctx: MigrationFlowContext | undefined,
): {
  unitId: string;
  targetPath: string;
  upstreamUnits: string[];
  sameFileTasks: Array<{ taskId: string; status: 'completed' | 'pending'; symbolsPreview: string[] }>;
} | undefined {
  const graph = ctx?.phase4TaskGraph;
  if (!graph) return undefined;

  const unit = task.compilationUnit
    ? graph.compilationUnits.find(u => u.id === task.compilationUnit)
    : undefined;

  const normalizeSrc = (filePath: string): string =>
    sourceRoot ? (normalizeSourcePath(filePath, sourceRoot) || filePath) : filePath;
  const taskSourceSet = new Set(task.sourceFiles.map(normalizeSrc));
  const taskTargetSet = new Set(task.targetFiles);
  const completedSet = new Set(ctx.checkpoint.getState().completedTasks);

  const sameFileTasks: Array<{ taskId: string; status: 'completed' | 'pending'; symbolsPreview: string[] }> = [];
  for (const other of graph.tasks) {
    if (other.id === task.id) continue;
    const sharesSource = other.sourceFiles.some(sf => taskSourceSet.has(normalizeSrc(sf)));
    const sharesTarget = other.targetFiles.some(tf => taskTargetSet.has(tf));
    if (!sharesSource && !sharesTarget) continue;
    sameFileTasks.push({
      taskId: other.id,
      status: completedSet.has(other.id) ? 'completed' : 'pending',
      symbolsPreview: (other.symbols ?? []).map(s => s.name).slice(0, 8),
    });
  }

  if (!unit && sameFileTasks.length === 0) return undefined;

  return {
    unitId: unit?.id ?? task.compilationUnit ?? 'default',
    targetPath: unit?.targetPath ?? '.',
    upstreamUnits: unit ? [...unit.dependsOn] : [],
    sameFileTasks,
  };
}

export function taskScopePayload(
  task: MigrationTask,
  sourceRoot?: string,
  ctx?: MigrationFlowContext,
): Record<string, unknown> {
  let symbols: Array<Record<string, unknown>> | undefined;
  if (task.symbols && task.symbols.length > 0) {
    const singleFile = task.sourceFiles.length === 1;
    const normalizedSingle = singleFile
      ? (sourceRoot
        ? (normalizeSourcePath(task.sourceFiles[0]!, sourceRoot) || task.sourceFiles[0]!)
        : task.sourceFiles[0]!)
      : undefined;
    const allInSingleFile = singleFile && task.symbols.every(sym => {
      const norm = sourceRoot ? (normalizeSourcePath(sym.file, sourceRoot) || sym.file) : sym.file;
      return norm === normalizedSingle || sym.file === task.sourceFiles[0]!;
    });
    symbols = task.symbols.map(sym => {
      const normalizedFile = sourceRoot
        ? (normalizeSourcePath(sym.file, sourceRoot) || sym.file)
        : sym.file;
      if (allInSingleFile) {
        return { name: sym.name, kind: sym.kind, startLine: sym.startLine, endLine: sym.endLine };
      }
      return { name: sym.name, kind: sym.kind, file: normalizedFile, startLine: sym.startLine, endLine: sym.endLine };
    });
  }
  const unitContext = buildUnitContext(task, sourceRoot, ctx);
  return {
    taskScope: {
      description: task.description,
      acceptanceCriteria: task.acceptanceCriteria,
      parityChecks: task.parityChecks,
      ...(task.lineRange ? { lineRange: task.lineRange } : {}),
      ...(symbols ? { symbols } : {}),
      ...(task.knowledgeBaseRef ? { knowledgeBaseRef: task.knowledgeBaseRef } : {}),
      ...(task.compilationUnit ? { compilationUnit: task.compilationUnit } : {}),
      ...(unitContext ? { unitContext } : {}),
    },
  };
}

export async function recordRetryTarget(ctx: MigrationFlowContext, details: RetryTargetDetails): Promise<void> {
  const normalizedSummary = normalizeFailureSummary(details.summary);
  const parts = [
    details.taskId ? `task=${details.taskId}` : undefined,
    details.wave !== undefined ? `wave=${details.wave}` : undefined,
    details.check ? `check=${details.check}` : undefined,
  ].filter((part): part is string => !!part);
  const target = parts.length > 0 ? parts.join(', ') : 'unscoped';
  ctx.logger.warn(
    `Recovery retry ${details.attempt}/${details.maxAttempts} targeting ${details.scope} (${target}): ${normalizedSummary}`,
  );
  await ctx.progress.appendRetryTarget({ ...details, summary: normalizedSummary });
}

export async function raiseTerminalExhaustion(ctx: MigrationFlowContext, details: TerminalExhaustionDetails): Promise<never> {
  const normalizedSummary = normalizeFailureSummary(details.summary);
  const normalized: TerminalExhaustionDetails = { ...details, summary: normalizedSummary };
  ctx.logger.event({
    type: 'terminal-exhaustion', reasonCode: normalized.reasonCode,
    wave: normalized.wave, taskId: normalized.taskId, check: normalized.check,
  });
  await ctx.checkpoint.setTerminalExhaustion(normalized);
  await ctx.progress.setTerminalExhaustion(normalized);
  await ctx.progress.appendEvent(`Terminal exhaustion (${normalized.reasonCode}): ${normalizedSummary}`);
  throw new TerminalExhaustionError(normalized);
}

// ─── Parity Helpers ────────────────────────────────────────────────────

export async function storeParityResult(
  ctx: MigrationFlowContext,
  agentResult: AgentResult,
  taskId: string,
): Promise<void> {
  if (!agentResult.extensions.outputParsed) return;
  const parsed = ParityVerifierSchema.safeParse(agentResult.extensions.structuredOutput);
  if (!parsed.success) return;
  const { status, parity, issues } = parsed.data;
  const data: ParityResultData = { status, parity, issues };
  ctx.parityResults.set(taskId, data);
  if (typeof ctx.checkpoint?.setParityResult === 'function') {
    await ctx.checkpoint.setParityResult(taskId, data);
  }
}

export function resolveParityResult(ctx: MigrationFlowContext, taskId: string): ParityResultData | undefined {
  const cached = ctx.parityResults.get(taskId);
  if (cached) return cached;
  const persisted = typeof ctx.checkpoint?.getParityResult === 'function'
    ? ctx.checkpoint.getParityResult(taskId)
    : undefined;
  if (persisted) {
    ctx.parityResults.set(taskId, persisted);
    return persisted;
  }
  return rehydrateParityFromLog(ctx, taskId);
}

export function checkParityResult(ctx: MigrationFlowContext, taskId: string): boolean {
  const result = resolveParityResult(ctx, taskId);
  if (!result) {
    ctx.logger.warn(`Parity result missing for ${taskId} — treating as failed`);
    return false;
  }
  if (result.status && result.status !== 'completed') return false;
  if (result.parity === 'pass') return true;
  if (result.parity === 'partial') return result.issues.every(i => i.severity === 'minor');
  return false;
}

export function hasNonMinorParityIssues(ctx: MigrationFlowContext, taskId: string): boolean {
  const result = resolveParityResult(ctx, taskId);
  if (!result) {
    ctx.logger.warn(`Parity result missing for ${taskId} — assuming blocking`);
    return true;
  }
  if (result.status && result.status !== 'completed') return true;
  return result.issues.some(i => i.severity !== 'minor');
}

export function getParityIssueSummary(ctx: MigrationFlowContext, taskId: string): string | undefined {
  const result = resolveParityResult(ctx, taskId);
  if (!result || result.issues.length === 0) return undefined;
  const bySeverity = { critical: 0, major: 0, minor: 0 };
  for (const issue of result.issues) bySeverity[issue.severity] = (bySeverity[issue.severity] ?? 0) + 1;
  const counts = Object.entries(bySeverity).filter(([, n]) => n > 0).map(([sev, n]) => `${n} ${sev}`).join(', ');
  const nonMinor = result.issues
    .filter(i => i.severity !== 'minor')
    .map(i => {
      let s = i.description;
      if (i.sourceLocation) s += ` [source: ${i.sourceLocation}]`;
      if (i.targetLocation) s += ` [target: ${i.targetLocation}]`;
      return s;
    })
    .slice(0, 5);
  return `${counts}: ${nonMinor.join('; ')}`;
}

export function resolverReducedScope(result: AgentResult): boolean {
  if (!result.extensions.outputParsed || !result.extensions.structuredOutput) return false;
  return (result.extensions.structuredOutput as Record<string, unknown>).scopeReduced === true;
}

const LOG_TIMESTAMP_RE = /(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?=\.events\.jsonl$|\.log$)/;

function rehydrateParityFromLog(ctx: MigrationFlowContext, taskId: string): ParityResultData | undefined {
  try {
    const taskLogDir = join(ctx.paths.logsAgentsDir, 'parity-verifier', taskId);
    let entries: string[];
    try { entries = readdirSync(taskLogDir); } catch { return undefined; }
    const candidates = entries
      .filter(f =>
        f.endsWith('.events.jsonl')
        || (f.endsWith('.log') && !f.endsWith('.live.log') && !f.endsWith('.stderr.log')),
      )
      .map(name => {
        const fullPath = join(taskLogDir, name);
        let mtimeMs = 0;
        try { mtimeMs = statSync(fullPath).mtimeMs; } catch { /* ignore */ }
        const timestamp = LOG_TIMESTAMP_RE.exec(name)?.[1];
        return { name, fullPath, mtimeMs, timestamp };
      })
      .sort((a, b) => {
        if (a.timestamp && b.timestamp && a.timestamp !== b.timestamp) {
          return b.timestamp.localeCompare(a.timestamp);
        }
        return b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name);
      });
    if (candidates.length === 0) return undefined;

    for (const candidate of candidates) {
      try {
        const raw = readFileSync(candidate.fullPath, 'utf-8');
        const textToParse = candidate.name.endsWith('.events.jsonl')
          ? parseCopilotJsonl(raw).textContent
          : raw;
        const parsed = parseAamfOutput(textToParse, ParityVerifierSchema);
        if (!parsed.parsed) continue;
        const { status, parity, issues } = parsed.data;
        const data: ParityResultData = { status, parity, issues };
        ctx.parityResults.set(taskId, data);
        ctx.logger.info(`Rehydrated parity result for ${taskId} (${parity}, ${issues.length} issues)`);
        return data;
      } catch {
        // Ignore unreadable/corrupt candidate and continue to older logs
      }
    }
    return undefined;
  } catch (err) {
    ctx.logger.warn(`Failed to rehydrate parity for ${taskId}: ${(err as Error).message}`);
    return undefined;
  }
}
