/**
 * Read-only node detail, live/historical agent output, and runtime log loader
 * for the AAMF migration visualizer.
 *
 * Reads strictly read-only from `<stateDir>/logs/agents/`, `<stateDir>/logs/migration.log`,
 * `<stateDir>/plan/`, and `<stateDir>/run.db` so inspecting live or completed
 * tasks never acquires locks or disrupts an active migration.
 *
 * @module observability/node-inspector
 */

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  formatAgentOutputStream,
  readAgentLogMetaFiles,
  readAgentLogTail,
} from '@cadre-dev/framework/runtime';
import type { FrozenPlan, GateFinding } from '../spec/contracts.js';
import { fileExists, readJson } from '../util/fs.js';

export { formatAgentOutputStream, formatAgentOutputStream as formatAgentOutputText };

export interface NodeInvocationDetail {
  readonly id: string;
  readonly role: string;
  readonly stage: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly model: string;
  readonly attempt: number;
  readonly status: 'running' | 'ok' | 'failed' | 'cancelled';
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly durationMs?: number;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly error?: string;
  readonly hasLogFile: boolean;
}

export interface NodeAttemptDetail {
  readonly attemptId: string;
  readonly taskId: string;
  readonly status: string;
  readonly createdAt: string;
  readonly summary?: string;
  readonly commandOutput?: string;
  readonly findings: readonly GateFinding[];
}

export interface NodeGateDetail {
  readonly gateName: string;
  readonly scopeId: string;
  readonly passed: boolean;
  readonly createdAt: string;
  readonly findings: readonly GateFinding[];
}

export interface MigrationLogItem {
  readonly timestamp: string;
  readonly level: string;
  readonly source: string;
  readonly message: string;
  readonly taskId?: string;
}

export interface NodePlanMetadata {
  readonly description?: string;
  readonly sourceFiles: readonly string[];
  readonly ownedPaths: readonly string[];
  readonly symbolNames: readonly string[];
  readonly acceptanceCriteria: readonly string[];
}

export interface NodeDetailPayload {
  readonly mode: 'tasks' | 'units';
  readonly nodeId: string;
  readonly plan?: NodePlanMetadata;
  readonly invocations: readonly NodeInvocationDetail[];
  readonly selectedInvocationId?: string;
  readonly outputFormatted: string;
  readonly outputRaw: string;
  readonly outputTruncated: boolean;
  readonly attempts: readonly NodeAttemptDetail[];
  readonly gates: readonly NodeGateDetail[];
  readonly logs: readonly MigrationLogItem[];
}

interface ProposalFileShape {
  readonly units?: readonly {
    readonly id: string;
    readonly name?: string;
    readonly targetPath?: string;
    readonly sourceFiles?: readonly string[];
  }[];
}

const MAX_AGENT_LOG_CHARS = 64_000;
const MAX_COMMAND_OUTPUT_CHARS = 12_000;
const MAX_MIGRATION_LOG_TAIL_BYTES = 512_000;

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Format a USD cost truncated (not rounded up) to 2 decimal places.
 */
export function formatCostUsd(costUsd: number): string {
  const safe = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
  const truncated = Math.floor((safe + 1e-9) * 100) / 100;
  return `$${truncated.toFixed(2)}`;
}

function tailText(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(-maxChars), truncated: true };
}

async function readTailUtf8(filePath: string, maxBytes: number): Promise<string> {
  const buf = await readFile(filePath);
  if (buf.length <= maxBytes) return buf.toString('utf-8');
  return buf.subarray(buf.length - maxBytes).toString('utf-8');
}

async function loadNodePlanMetadata(
  stateDir: string,
  mode: 'tasks' | 'units',
  nodeId: string,
): Promise<{ readonly plan?: NodePlanMetadata; readonly unitTaskIds: readonly string[] }> {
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
          };
        }
      }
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
 * Load recent runtime log lines from `<stateDir>/logs/migration.log`.
 */
export async function loadRecentMigrationLogs(
  stateDir: string,
  limit = 120,
  matchTokens?: readonly string[],
): Promise<readonly MigrationLogItem[]> {
  const logPath = join(resolve(stateDir), 'logs', 'migration.log');
  if (!(await fileExists(logPath))) return [];
  let raw: string;
  try {
    raw = await readTailUtf8(logPath, MAX_MIGRATION_LOG_TAIL_BYTES);
  } catch {
    return [];
  }

  const tokens = matchTokens?.filter((t) => t.length > 0) ?? [];
  const items: MigrationLogItem[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const entry = JSON.parse(trimmed) as Record<string, unknown>;
      const message = typeof entry['message'] === 'string' ? entry['message'] : '';
      const taskId = typeof entry['taskId'] === 'string' ? entry['taskId'] : undefined;
      if (tokens.length > 0) {
        const matches = tokens.some(
          (tok) => taskId === tok || message.includes(`"${tok}"`) || message.includes(tok),
        );
        if (!matches) continue;
      }
      items.push({
        timestamp: typeof entry['timestamp'] === 'string' ? entry['timestamp'] : '',
        level: typeof entry['level'] === 'string' ? entry['level'] : 'info',
        source: typeof entry['source'] === 'string' ? entry['source'] : 'runtime',
        message,
        ...(taskId !== undefined ? { taskId } : {}),
      });
    } catch {
      // Skip partial/non-JSON tail line
    }
  }
  return items.slice(-Math.max(1, limit));
}

function queryLedgerDetails(
  dbPath: string,
  mode: 'tasks' | 'units',
  nodeId: string,
  scopeTaskIds: readonly string[],
): {
  readonly invocations: readonly NodeInvocationDetail[];
  readonly attempts: readonly NodeAttemptDetail[];
  readonly gates: readonly NodeGateDetail[];
} {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const invRows = (
      mode === 'tasks'
        ? db
          .prepare(
            `SELECT id, stage, role, task_id, unit_id, model, attempt,
                    input_tokens, cached_tokens, output_tokens, cost_usd,
                    duration_ms, status, error, created_at
             FROM invocations WHERE task_id = ? ORDER BY created_at ASC`,
          )
          .all(nodeId)
        : db
          .prepare(
            `SELECT id, stage, role, task_id, unit_id, model, attempt,
                    input_tokens, cached_tokens, output_tokens, cost_usd,
                    duration_ms, status, error, created_at
             FROM invocations WHERE unit_id = ? ORDER BY created_at ASC`,
          )
          .all(nodeId)
    ) as Record<string, unknown>[];

    const invocations: NodeInvocationDetail[] = invRows.map((r) => {
      const taskId = asOptionalString(r['task_id']);
      const unitId = asOptionalString(r['unit_id']);
      const error = asOptionalString(r['error']);
      const createdAt = asString(r['created_at']);
      return {
        id: asString(r['id']),
        role: asString(r['role']),
        stage: `stage${Number(r['stage'] ?? 0)}`,
        ...(taskId !== undefined ? { taskId } : {}),
        ...(unitId !== undefined ? { unitId } : {}),
        model: asString(r['model']),
        attempt: Number(r['attempt'] ?? 1),
        status: asString(r['status']) as NodeInvocationDetail['status'],
        startedAt: createdAt,
        completedAt: createdAt,
        durationMs: Number(r['duration_ms'] ?? 0),
        inputTokens: Number(r['input_tokens'] ?? 0),
        cachedTokens: Number(r['cached_tokens'] ?? 0),
        outputTokens: Number(r['output_tokens'] ?? 0),
        costUsd: Number(r['cost_usd'] ?? 0),
        ...(error !== undefined ? { error } : {}),
        hasLogFile: false,
      };
    });

    const taskIds = scopeTaskIds.length > 0 ? scopeTaskIds : mode === 'tasks' ? [nodeId] : [];
    const attempts: NodeAttemptDetail[] = [];
    if (taskIds.length > 0) {
      const placeholders = taskIds.map(() => '?').join(',');
      const attemptRows = db
        .prepare(
          `SELECT attempt_id, task_id, status, diagnostic_json, created_at
           FROM attempts WHERE task_id IN (${placeholders})
           ORDER BY created_at DESC LIMIT 25`,
        )
        .all(...taskIds) as Record<string, unknown>[];
      for (const r of attemptRows) {
        let summary: string | undefined;
        let commandOutput: string | undefined;
        let findings: GateFinding[] = [];
        if (typeof r['diagnostic_json'] === 'string') {
          try {
            const diag = JSON.parse(r['diagnostic_json']) as Record<string, unknown>;
            if (typeof diag['summary'] === 'string') summary = diag['summary'];
            if (typeof diag['commandOutput'] === 'string') {
              commandOutput = tailText(diag['commandOutput'], MAX_COMMAND_OUTPUT_CHARS).text;
            }
            if (Array.isArray(diag['findings'])) {
              findings = diag['findings'] as GateFinding[];
            }
          } catch {
            // Ignore malformed diagnostic JSON
          }
        }
        attempts.push({
          attemptId: asString(r['attempt_id']),
          taskId: asString(r['task_id']),
          status: asString(r['status']),
          createdAt: asString(r['created_at']),
          ...(summary !== undefined ? { summary } : {}),
          ...(commandOutput !== undefined ? { commandOutput } : {}),
          findings,
        });
      }
    }

    const scopeIds = [...new Set([nodeId, ...taskIds])];
    const gates: NodeGateDetail[] = [];
    if (scopeIds.length > 0) {
      const placeholders = scopeIds.map(() => '?').join(',');
      const gateRows = db
        .prepare(
          `SELECT gate_name, scope_id, passed, findings_json, created_at
           FROM gate_results WHERE scope_id IN (${placeholders})
           ORDER BY created_at DESC LIMIT 30`,
        )
        .all(...scopeIds) as Record<string, unknown>[];
      for (const r of gateRows) {
        let findings: GateFinding[] = [];
        if (typeof r['findings_json'] === 'string') {
          try {
            findings = JSON.parse(r['findings_json']) as GateFinding[];
          } catch {
            findings = [];
          }
        }
        gates.push({
          gateName: asString(r['gate_name']),
          scopeId: asString(r['scope_id']),
          passed: Number(r['passed']) === 1,
          createdAt: asString(r['created_at']),
          findings,
        });
      }
    }

    return { invocations, attempts, gates };
  } catch {
    return { invocations: [], attempts: [], gates: [] };
  } finally {
    db?.close();
  }
}

/**
 * Load full live and historical details, invocations, gate results, agent
 * output stream, and filtered migration log entries for a task or unit.
 */
export async function loadNodeDetail(
  stateDir: string,
  mode: 'tasks' | 'units',
  nodeId: string,
  requestedInvocationId?: string,
): Promise<NodeDetailPayload> {
  const resolvedDir = resolve(stateDir);
  const { plan, unitTaskIds } = await loadNodePlanMetadata(resolvedDir, mode, nodeId);

  const dbPath = join(resolvedDir, 'run.db');
  const fromDb = (await fileExists(dbPath))
    ? queryLedgerDetails(dbPath, mode, nodeId, unitTaskIds)
    : { invocations: [], attempts: [], gates: [] };

  const metaFiles = await readAgentLogMetaFiles(join(resolvedDir, 'logs', 'agents'));
  const matchingMeta = metaFiles.filter(({ meta }) =>
    mode === 'tasks' ? meta.taskId === nodeId : meta.unitId === nodeId,
  );

  const logPathById = new Map<string, string>();
  const mergedById = new Map<string, NodeInvocationDetail>();
  for (const inv of fromDb.invocations) {
    mergedById.set(inv.id, inv);
  }

  for (const { meta, logPath } of matchingMeta) {
    const hasLog = await fileExists(logPath);
    if (hasLog) logPathById.set(meta.id, logPath);
    const existing = mergedById.get(meta.id);
    mergedById.set(meta.id, {
      id: meta.id,
      role: meta.role,
      stage: meta.stage,
      ...(meta.taskId !== undefined ? { taskId: meta.taskId } : {}),
      ...(meta.unitId !== undefined ? { unitId: meta.unitId } : {}),
      model: meta.model,
      attempt: meta.attempt,
      status: existing && existing.status !== 'running' ? existing.status : meta.status,
      startedAt: meta.startedAt,
      ...(meta.completedAt ?? existing?.completedAt ? { completedAt: meta.completedAt ?? existing?.completedAt } : {}),
      ...(meta.durationMs ?? existing?.durationMs !== undefined ? { durationMs: meta.durationMs ?? existing?.durationMs } : {}),
      inputTokens: meta.inputTokens ?? existing?.inputTokens ?? 0,
      cachedTokens: meta.cachedTokens ?? existing?.cachedTokens ?? 0,
      outputTokens: meta.outputTokens ?? existing?.outputTokens ?? 0,
      costUsd: meta.costUsd ?? existing?.costUsd ?? 0,
      ...(meta.error ?? existing?.error ? { error: meta.error ?? existing?.error } : {}),
      hasLogFile: hasLog,
    });
  }

  const invocations = [...mergedById.values()].sort((a, b) =>
    b.startedAt.localeCompare(a.startedAt) || b.attempt - a.attempt,
  );

  // Pick requested invocation, else latest running invocation with a log, else latest with a log
  let selectedId =
    requestedInvocationId && logPathById.has(requestedInvocationId)
      ? requestedInvocationId
      : undefined;
  if (!selectedId) {
    const runningWithLog = invocations.find((i) => i.status === 'running' && i.hasLogFile);
    const latestWithLog = invocations.find((i) => i.hasLogFile);
    selectedId = runningWithLog?.id ?? latestWithLog?.id ?? invocations[0]?.id;
  }

  const tail = selectedId && logPathById.has(selectedId)
    ? await readAgentLogTail(logPathById.get(selectedId)!, MAX_AGENT_LOG_CHARS)
    : { raw: '', formatted: '', truncated: false };

  const matchTokens = mode === 'tasks' ? [nodeId] : [nodeId, ...unitTaskIds];
  const logs = await loadRecentMigrationLogs(resolvedDir, 80, matchTokens);

  return {
    mode,
    nodeId,
    ...(plan !== undefined ? { plan } : {}),
    invocations,
    ...(selectedId !== undefined ? { selectedInvocationId: selectedId } : {}),
    outputFormatted: tail.formatted,
    outputRaw: tail.raw,
    outputTruncated: tail.truncated,
    attempts: fromDb.attempts,
    gates: fromDb.gates,
    logs,
  };
}
