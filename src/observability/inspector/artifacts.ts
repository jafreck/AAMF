/**
 * Plan metadata lookup, migration.log tail filtering, unit activity breakdown,
 * stage artifact summaries, and trusted progress.json reading.
 *
 * @module observability/inspector/artifacts
 */

import { join, resolve } from "node:path";
import type { FrozenPlan } from "../../spec/contracts.js";
import { fileExists, readJson } from "../../util/fs.js";
import type { ActivitySpanRow } from "../../workspace/run-ledger.js";
import type { ProgressSnapshot } from "../progress-types.js";
import { readTailUtf8 } from "./agent-output.js";
import {
  MAX_MIGRATION_LOG_TAIL_BYTES,
  PROGRESS_JSON_WIP_GRACE_MS,
  type MigrationLogFilter,
  type MigrationLogItem,
  type NodeGateDetail,
  type NodeInvocationDetail,
  type NodePlanMetadata,
  type ProposalFileShape,
  type StageArtifactSummary,
  type UnitActivityBreakdown,
} from "./types.js";

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildTokenBoundaryRegex(token: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_:-])${escapeRegex(token)}(?![A-Za-z0-9_:-])`);
}

/**
 * Parse a stage value (`0..4`, `'0'..'4'`, `'stage0'..'stage4'`) into a numeric stage index.
 */

export async function loadNodePlanMetadata(
  stateDir: string,
  mode: 'tasks' | 'units',
  nodeId: string,
): Promise<{ readonly plan?: NodePlanMetadata; readonly unitTaskIds: readonly string[]; readonly frozenPlan?: FrozenPlan }> {
  const frozenPath = join(stateDir, 'plan', 'frozen-plan.json');
  if (await fileExists(frozenPath)) {
    try {
      const frozen = await readJson<FrozenPlan>(frozenPath);
      if (mode === 'tasks') {
        const task = frozen.tasks.find((t) => t.id === nodeId);
        if (task) {
          return {
            plan: {
              description: task.description,
              sourceFiles: task.sourceFiles,
              ownedPaths: task.ownedPaths,
              symbolNames: task.symbolNames,
              acceptanceCriteria: task.acceptanceCriteria,
            },
            unitTaskIds: [nodeId],
            frozenPlan: frozen,
          };
        }
        const lifecyclePrefix = nodeId.startsWith('spine:')
          ? 'spine:'
          : nodeId.startsWith('integrate:')
            ? 'integrate:'
            : undefined;
        if (lifecyclePrefix) {
          const isSpine = lifecyclePrefix === 'spine:';
          const unit = frozen.units.find((u) => u.id === nodeId.slice(lifecyclePrefix.length));
          if (unit) {
            return {
              plan: {
                description: isSpine
                  ? `Step A (JIT Unit Spine): Author internal state/dispatch spine for wide unit "${unit.name}" against live compiled upstream APIs so parallel leaf tasks can implement concurrently.`
                  : `Step C (Final Unit Integration): Wire and clean up all internal seams across "${unit.targetPath}" after parallel leaf merges so the unit builds and passes all unit tests cohesively.`,
                sourceFiles: unit.sourceFiles.slice(0, 8),
                ownedPaths: [unit.targetPath],
                symbolNames: [],
                acceptanceCriteria: [
                  isSpine
                    ? `Unit "${unit.id}" compiles cleanly with internal state/dispatch spine ready for leaf tasks`
                    : `All leaf modules in "${unit.id}" are wired and pass unit tests`,
                ],
              },
              unitTaskIds: [nodeId],
              frozenPlan: frozen,
            };
          }
        }
      } else {
        const unit = frozen.units.find((u) => u.id === nodeId);
        const unitTasks = frozen.tasks.filter((t) => t.unitId === nodeId);
        if (unit) {
          return {
            plan: {
              description: `Compilation unit "${unit.name}" (${unit.targetPath})`,
              sourceFiles: unit.sourceFiles,
              ownedPaths: [unit.targetPath],
              symbolNames: [],
              acceptanceCriteria: [],
            },
            unitTaskIds: unitTasks.map((t) => t.id),
            frozenPlan: frozen,
          };
        }
      }
      return { unitTaskIds: mode === 'tasks' ? [nodeId] : [], frozenPlan: frozen };
    } catch {
      // Fall through to proposal check
    }
  }

  if (mode === 'units') {
    const proposalPath = join(stateDir, 'plan', 'architecture-proposal.json');
    if (await fileExists(proposalPath)) {
      try {
        const proposal = await readJson<ProposalFileShape>(proposalPath);
        const unit = proposal.units?.find((u) => u.id === nodeId);
        if (unit) {
          return {
            plan: {
              description: `Planned unit "${unit.name ?? unit.id}" (${unit.targetPath ?? unit.id})`,
              sourceFiles: unit.sourceFiles ?? [],
              ownedPaths: unit.targetPath ? [unit.targetPath] : [],
              symbolNames: [],
              acceptanceCriteria: [],
            },
            unitTaskIds: [],
          };
        }
      } catch {
        // Ignore unreadable proposal
      }
    }
  }

  return { unitTaskIds: mode === 'tasks' ? [nodeId] : [] };
}

/**
 * Load recent runtime log lines from `<stateDir>/logs/migration.log` with exact
 * structured field matching and word-boundary message matching.
 */

export async function loadRecentMigrationLogs(
  stateDir: string,
  limit = 120,
  filterOrTokens?: readonly string[] | MigrationLogFilter,
): Promise<readonly MigrationLogItem[]> {
  const logPath = join(resolve(stateDir), 'logs', 'migration.log');
  if (!(await fileExists(logPath))) return [];
  let raw: string;
  try {
    raw = await readTailUtf8(logPath, MAX_MIGRATION_LOG_TAIL_BYTES);
  } catch {
    return [];
  }

  const filter: MigrationLogFilter = Array.isArray(filterOrTokens)
    ? { tokens: filterOrTokens }
    : ((filterOrTokens as MigrationLogFilter | undefined) ?? {});

  const levelFilter = filter.level ? filter.level.trim().toLowerCase() : undefined;
  const stageFilter = filter.stage;
  const stageRegex = stageFilter !== undefined ? new RegExp(`\\bstage\\s*${stageFilter}\\b`, 'i') : undefined;
  const unitIdFilter = filter.unitId?.trim() || undefined;
  const unitRegex = unitIdFilter ? buildTokenBoundaryRegex(unitIdFilter) : undefined;
  const taskIdFilter = filter.taskId?.trim() || undefined;
  const taskRegex = taskIdFilter ? buildTokenBoundaryRegex(taskIdFilter) : undefined;
  const tokenMatchers = (filter.tokens ?? [])
    .filter((t) => t.length > 0)
    .map((tok) => ({ tok, regex: buildTokenBoundaryRegex(tok) }));

  const items: MigrationLogItem[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const entry = JSON.parse(trimmed) as Record<string, unknown>;
      const message = typeof entry['message'] === 'string' ? entry['message'] : '';
      const level = typeof entry['level'] === 'string' ? entry['level'] : 'info';
      const taskId = typeof entry['taskId'] === 'string' ? entry['taskId'] : undefined;
      const unitId = typeof entry['unitId'] === 'string' ? entry['unitId'] : undefined;
      const stage =
        typeof entry['stage'] === 'number' && Number.isFinite(entry['stage'])
          ? entry['stage']
          : undefined;

      if (levelFilter && level.toLowerCase() !== levelFilter) continue;
      if (stageFilter !== undefined) {
        const matchesStage = stage !== undefined ? stage === stageFilter : (stageRegex?.test(message) ?? false);
        if (!matchesStage) continue;
      }
      if (unitIdFilter) {
        const matchesUnit = unitId !== undefined ? unitId === unitIdFilter : (unitRegex?.test(message) ?? false);
        if (!matchesUnit) continue;
      }
      if (taskIdFilter) {
        const matchesTask = taskId !== undefined ? taskId === taskIdFilter : (taskRegex?.test(message) ?? false);
        if (!matchesTask) continue;
      }
      if (tokenMatchers.length > 0) {
        const matches = tokenMatchers.some(
          ({ tok, regex }) => taskId === tok || unitId === tok || regex.test(message),
        );
        if (!matches) continue;
      }

      items.push({
        timestamp: typeof entry['timestamp'] === 'string' ? entry['timestamp'] : '',
        level,
        source: typeof entry['source'] === 'string' ? entry['source'] : 'runtime',
        message,
        ...(taskId !== undefined ? { taskId } : {}),
        ...(unitId !== undefined ? { unitId } : {}),
        ...(stage !== undefined ? { stage } : {}),
      });
    } catch {
      // Skip partial/non-JSON tail line
    }
  }
  return items.slice(-Math.max(1, limit));
}


function classifyUnitActivityKind(
  item: { readonly role?: string; readonly taskId?: string; readonly spanKind?: string },
): { readonly kind: string; readonly label: string } {
  if (item.spanKind) {
    if (item.spanKind === 'unit-gate-det') return { kind: 'unit-gate-det', label: 'Unit Deterministic Gates' };
    if (item.spanKind === 'unit-gate-audit' || item.spanKind === 'unit-audit-shard') {
      return { kind: 'unit-gate-audit', label: 'Unit Semantic Audit' };
    }
    if (item.spanKind === 'unit-resolver') return { kind: 'resolver', label: 'Unit Resolver' };
    if (item.spanKind === 'unit-wip-health') return { kind: 'unit-wip-health', label: 'WIP Health Checks' };
    if (item.spanKind === 'api-evolution') return { kind: 'api-evolution', label: 'API Evolution' };
    if (item.spanKind === 'unit-publish') return { kind: 'unit-publish', label: 'Unit Publish' };
  }
  const role = item.role ?? 'agent';
  if (item.taskId?.startsWith('spine:')) return { kind: 'spine', label: 'JIT Unit Spine' };
  if (item.taskId?.startsWith('integrate:')) return { kind: 'integrate', label: 'Final Unit Integration' };
  if (role === 'implementer') return { kind: 'implementer', label: 'Implementer' };
  if (role === 'auditor') {
    return item.taskId
      ? { kind: 'task-audit', label: 'Task Audit' }
      : { kind: 'unit-gate-audit', label: 'Unit Semantic Audit' };
  }
  if (role === 'resolver') return { kind: 'resolver', label: 'Unit Resolver' };
  if (role === 'api-evolver' || role === 'evolution') {
    return { kind: 'api-evolution', label: 'API Evolution' };
  }
  return { kind: role, label: role };
}


export function computeUnitBreakdown(
  invocations: readonly NodeInvocationDetail[],
  gates: readonly NodeGateDetail[],
  spans: readonly ActivitySpanRow[],
): readonly UnitActivityBreakdown[] {
  const buckets = new Map<string, { label: string; count: number; durationMs: number; costUsd: number }>();
  const add = (kind: string, label: string, durationMs: number, costUsd: number): void => {
    const existing = buckets.get(kind) ?? { label, count: 0, durationMs: 0, costUsd: 0 };
    existing.count += 1;
    existing.durationMs += Math.max(0, durationMs);
    existing.costUsd += Math.max(0, costUsd);
    buckets.set(kind, existing);
  };

  for (const inv of invocations) {
    const { kind, label } = classifyUnitActivityKind({ role: inv.role, taskId: inv.taskId });
    add(kind, label, inv.durationMs ?? 0, inv.costUsd);
  }

  for (const gate of gates) {
    if ((gate.durationMs ?? 0) > 0) {
      const isUnitGate = gate.gateName.startsWith('unit-');
      add(
        isUnitGate ? 'unit-gate-det' : 'task-gate',
        isUnitGate ? 'Unit Deterministic Gates' : 'Task Verification Gates',
        gate.durationMs ?? 0,
        0,
      );
    }
  }

  // Include non-invocation spans that have recorded durations (e.g. unit-wip-health, api-evolution, unit-publish)
  for (const span of spans) {
    if (span.invocationId || span.kind === 'unit' || span.kind === 'stage') continue;
    if (span.kind === 'unit-gate-det' && buckets.has('unit-gate-det')) continue;
    if (span.kind === 'unit-gate-audit' && buckets.has('unit-gate-audit')) continue;
    const { kind, label } = classifyUnitActivityKind({ spanKind: span.kind });
    add(kind, label, span.durationMs ?? 0, 0);
  }

  return [...buckets.entries()]
    .map(([kind, b]) => ({
      kind,
      label: b.label,
      count: b.count,
      durationMs: Math.round(b.durationMs),
      costUsd: Math.round(b.costUsd * 1_000_000) / 1_000_000,
    }))
    .sort((a, b) => b.durationMs - a.durationMs || b.costUsd - a.costUsd || a.kind.localeCompare(b.kind));
}


export async function loadStageArtifacts(stateDir: string, stage: number): Promise<readonly StageArtifactSummary[]> {
  interface ArtifactCandidate {
    readonly name: string;
    readonly relPath: string;
    readonly fallbackRelPath?: string;
  }
  const candidates: ArtifactCandidate[] =
    stage === 0
      ? [
          {
            name: 'source-summary.json',
            relPath: join('analysis', 'source-summary.json'),
            fallbackRelPath: join('plan', 'source-summary.json'),
          },
          { name: 'file-sccs.json', relPath: join('analysis', 'file-sccs.json') },
        ]
      : stage === 1
        ? [
            { name: 'architecture-proposal.json', relPath: join('plan', 'architecture-proposal.json') },
            { name: 'architecture.md', relPath: join('plan', 'architecture.md') },
            { name: 'patterns.md', relPath: join('plan', 'patterns.md') },
            { name: 'charter.md', relPath: join('plan', 'charter.md') },
            { name: 'boundary-review.json', relPath: join('plan', 'boundary-review.json') },
          ]
        : stage === 2
          ? [
              { name: 'frozen-plan.json', relPath: join('plan', 'frozen-plan.json') },
              { name: 'parallel-width.json', relPath: join('plan', 'parallel-width.json') },
            ]
          : stage === 5
            ? [
                { name: 'report.json', relPath: join('reports', 'report.json') },
                { name: 'report.md', relPath: join('reports', 'report.md') },
              ]
            : [];

  return Promise.all(
    candidates.map(async ({ name, relPath, fallbackRelPath }): Promise<StageArtifactSummary> => {
      let resolvedRelPath = relPath;
      let fullPath = join(stateDir, resolvedRelPath);
      let exists = await fileExists(fullPath);
      if (!exists && fallbackRelPath !== undefined) {
        const fallbackFull = join(stateDir, fallbackRelPath);
        if (await fileExists(fallbackFull)) {
          resolvedRelPath = fallbackRelPath;
          fullPath = fallbackFull;
          exists = true;
        }
      }
      if (!exists || !name.endsWith('.json')) {
        return { name, path: resolvedRelPath, exists };
      }
      try {
        const parsed = await readJson<Record<string, unknown>>(fullPath);
        const summary: Record<string, unknown> = {};
        if (Array.isArray(parsed['units'])) summary['units'] = parsed['units'].length;
        if (Array.isArray(parsed['tasks'])) summary['tasks'] = parsed['tasks'].length;
        if (Array.isArray(parsed['files'])) summary['files'] = parsed['files'].length;
        if (Array.isArray(parsed['sccs'])) summary['sccs'] = parsed['sccs'].length;
        if (typeof parsed['totalLines'] === 'number') summary['totalLines'] = parsed['totalLines'];
        if (typeof parsed['effectiveParallelWidth'] === 'number') {
          summary['effectiveParallelWidth'] = parsed['effectiveParallelWidth'];
        }
        if (typeof parsed['planHash'] === 'string') {
          summary['planHash'] = parsed['planHash'].slice(0, 12);
        }
        if (typeof parsed['assuranceLevel'] === 'string') {
          summary['assuranceLevel'] = parsed['assuranceLevel'];
        }
        return {
          name,
          path: resolvedRelPath,
          exists: true,
          ...(Object.keys(summary).length > 0 ? { summary } : {}),
        };
      } catch {
        return { name, path: resolvedRelPath, exists: true };
      }
    }),
  );
}

/**
 * Unified read-only entity inspector supporting all 6 visualizer entity kinds:
 * `stage`, `session`, `unit`, `task`, `invocation`, and `safe-point`.
 */

export async function readTrustedProgressSnapshot(
  resolvedDir: string,
  runMeta: { readonly runId: string; readonly updatedAt: string } | undefined,
  currentGeneration: number | undefined,
): Promise<ProgressSnapshot | undefined> {
  const progressPath = join(resolvedDir, 'progress.json');
  if (!(await fileExists(progressPath))) return undefined;
  try {
    const progressJson = await readJson<ProgressSnapshot>(progressPath);
    const progressSameRun =
      runMeta === undefined
      || progressJson.runId === runMeta.runId
      || progressJson.runId === 'waiting';
    const gen = currentGeneration ?? 0;
    const progressGenOk =
      gen === 0
        ? progressJson.generation === undefined || progressJson.generation === 0
        : progressJson.generation === gen;
    const progressUpdatedMs = progressJson.updatedAt ? Date.parse(progressJson.updatedAt) : Number.NaN;
    const metaUpdatedMs = runMeta?.updatedAt ? Date.parse(runMeta.updatedAt) : Number.NaN;
    const canTrust =
      progressSameRun
      && progressGenOk
      && (gen === 0
        || (Number.isFinite(progressUpdatedMs)
          && (!Number.isFinite(metaUpdatedMs) || progressUpdatedMs >= metaUpdatedMs - PROGRESS_JSON_WIP_GRACE_MS)));
    return canTrust ? progressJson : undefined;
  } catch {
    return undefined;
  }
}

