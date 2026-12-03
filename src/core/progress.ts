import { join } from 'node:path';
import { atomicWrite, ensureDir } from '../util/fs.js';
import { MigrationConfig } from '../config/schema.js';
import { deriveCompletedPhases, deriveCurrentPhase, type CheckpointState, type TerminalExhaustionState } from './checkpoint.js';
import type { TaskDetails } from '../agents/types.js';
import { formatDuration } from '../util/format.js';

const PROGRESS_PHASES: ReadonlyArray<readonly [number, string]> = [
  [0, 'KB Indexing'],
  [1, 'Task Graph Construction'],
  [2, 'Knowledge Base Construction'],
  [3, 'Migration Planning'],
  [4, 'Iterative Migration'],
  [5, 'Final Parity Verification'],
  [6, 'E2E Testing & Documentation'],
  [7, 'Idiomatic Refactor'],
  [8, 'Completion'],
];

export interface EpochLifecycleEvent {
  epoch: number;
  milestone: 'started' | 'completed' | 'sync-entered' | 'sync-released' | 'convergence';
  iteration?: number;
  converged?: boolean;
  remainingFailures?: number;
}

export interface RetryTargetEvent {
  scope: 'task' | 'parity' | 'command' | 'wave';
  attempt: number;
  maxAttempts: number;
  taskId?: string;
  wave?: number;
  check?: string;
  summary: string;
}

interface EpochPlanEntry {
  epoch: number;
  taskIds: string[];
}

export class ProgressWriter {
  private phases: Map<number, { name: string; status: string; notes?: string; exitCode?: number; stderr?: string }> = new Map();
  private tasks: Map<string, { status: string; details?: TaskDetails }> = new Map();
  private events: string[] = [];
  private epochLifecycle: EpochLifecycleEvent[] = [];
  private epochPlan: EpochPlanEntry[] = [];
  private retryTargets: RetryTargetEvent[] = [];
  private terminalExhaustion?: TerminalExhaustionState;
  private totalTasks: number = 0;
  private totalEpochs: number = 0;
  private tokenUsage: { total: number; byPhase: Record<number, number>; byAgent: Record<string, number> } = { total: 0, byPhase: {}, byAgent: {} };
  private costUsd?: number;
  private cacheHitRate?: number;
  private startTime: Date = new Date();
  private agentStatuses: Map<string, string> = new Map();
  private cumulativeDurationMs: number = 0;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private filePath: string, private readonly projectNameOverride?: string) {}

  /** Initialize fresh progress.md */
  async initialize(config: MigrationConfig): Promise<void> {
    this.startTime = new Date();
    this.retryTargets = [];
    this.terminalExhaustion = undefined;
    this.epochPlan = [];
    this.totalEpochs = 0;
    this.costUsd = undefined;
    this.cacheHitRate = undefined;
    this.agentStatuses.clear();
    this.phases.clear();
    for (const [id, name] of PROGRESS_PHASES) {
      this.phases.set(id, { name, status: 'pending' });
    }

    await this.enqueueWrite(config.projectName);
  }

  /** Reconstruct progress state from a checkpoint (used on resume). */
  reconstructFromCheckpoint(
    state: Pick<
      CheckpointState,
      | '__flowCheckpoint'
      | 'completedTasks'
      | 'blockedTasks'
      | 'failedTasks'
      | 'tokenUsage'
      | 'resumeCount'
      | 'terminalExhaustion'
    > & { completedPhases?: number[]; currentPhase?: number },
  ): void {
    // Ensure all phase definitions (0–8) exist with clean baseline status
    this.phases.clear();
    for (const [id, name] of PROGRESS_PHASES) {
      this.phases.set(id, { name, status: 'pending' });
    }

    const completedPhases = state.completedPhases ?? deriveCompletedPhases(state.__flowCheckpoint);
    const currentPhase = state.currentPhase ?? deriveCurrentPhase(state.__flowCheckpoint);

    // Mark completed phases
    for (const phaseId of completedPhases) {
      const phase = this.phases.get(phaseId);
      if (phase) phase.status = 'completed';
    }

    // Mark current phase as in-progress
    if (currentPhase >= 0 && currentPhase <= 8) {
      const current = this.phases.get(currentPhase);
      if (current) current.status = 'in-progress';
    }

    // Mark completed tasks
    for (const taskId of state.completedTasks) {
      this.tasks.set(taskId, { status: 'completed' });
    }

    // Mark blocked tasks
    for (const taskId of state.blockedTasks) {
      this.tasks.set(taskId, { status: 'blocked' });
    }

    // Mark failed tasks
    for (const failed of state.failedTasks) {
      this.tasks.set(failed.taskId, { status: 'failed', details: { error: failed.lastError } });
    }

    // Restore token usage (full breakdown)
    this.tokenUsage = {
      total: state.tokenUsage.total,
      byPhase: { ...state.tokenUsage.byPhase },
      byAgent: { ...state.tokenUsage.byAgent },
    };

    // Set total tasks count from checkpoint data
    this.totalTasks = state.completedTasks.length + state.blockedTasks.length + state.failedTasks.length;

    // Add resume event
    this.events.push(`[${new Date().toISOString()}] Resumed from checkpoint (resume #${state.resumeCount})`);
    this.terminalExhaustion = state.terminalExhaustion;
  }

  /** Update current phase status */
  async updatePhase(phase: number, status: string, notes?: string, exitCode?: number, stderr?: string): Promise<void> {
    const existing = this.phases.get(phase);
    if (existing) {
      existing.status = status;
      existing.notes = notes;
      existing.exitCode = exitCode;
      existing.stderr = stderr;
    }
    await this.writeCurrentState();
  }

  /** Set total task count for progress bar */
  setTotalTasks(count: number): void {
    this.totalTasks = count;
  }

  /** Set total precomputed epoch count for Phase 4 sync-epoch mode. */
  setTotalEpochs(count: number): void {
    this.totalEpochs = count;
  }

  /** Persist the precomputed epoch ordering for Phase 4 sync-epoch mode. */
  async setEpochPlan(epochs: string[][]): Promise<void> {
    this.epochPlan = epochs.map((taskIds, epoch) => ({ epoch, taskIds: [...taskIds] }));
    this.totalEpochs = epochs.length;
    await this.writeCurrentState();
  }

  /** Update task progress within Phase 4 */
  async updateTask(taskId: string, status: string, details?: TaskDetails): Promise<void> {
    this.tasks.set(taskId, { status, details });
    await this.writeCurrentState();
  }

  /** Update token usage with full breakdown and flush to disk */
  async setTokenUsage(data: {
    total: number;
    byPhase: Record<number, number>;
    byAgent: Record<string, number>;
    costUsd?: number;
    cacheHitRate?: number;
  }): Promise<void> {
    this.tokenUsage = { total: data.total, byPhase: { ...data.byPhase }, byAgent: { ...data.byAgent } };
    if (data.costUsd !== undefined) {
      this.costUsd = data.costUsd;
    }
    if (data.cacheHitRate !== undefined) {
      this.cacheHitRate = data.cacheHitRate;
    }
    await this.writeCurrentState();
  }

  /** Append a timestamped event */
  async appendEvent(event: string): Promise<void> {
    const timestamp = new Date().toISOString();
    this.events.push(`[${timestamp}] ${event}`);
    await this.writeCurrentState();
  }

  /** Append a structured epoch lifecycle event. */
  async appendEpochLifecycle(event: EpochLifecycleEvent): Promise<void> {
    this.epochLifecycle.push(event);
    await this.writeCurrentState();
  }

  /** Append retry-target observability for recovery attempts. */
  async appendRetryTarget(event: RetryTargetEvent): Promise<void> {
    this.retryTargets.push(event);
    await this.writeCurrentState();
  }

  /** Persist or clear terminal fail-fast metadata for progress output. */
  async setTerminalExhaustion(terminalExhaustion?: TerminalExhaustionState): Promise<void> {
    this.terminalExhaustion = terminalExhaustion;
    await this.writeCurrentState();
  }

  /**
   * Record which agent is currently active (or clear it).
   * Appears in progress.md so observers see live agent activity.
   */
  async setAgentStatus(agent: string, status: string | null): Promise<void> {
    if (status === null) {
      this.agentStatuses.delete(agent);
    } else {
      this.agentStatuses.set(agent, status);
    }
    await this.writeCurrentState();
  }

  /** Set the accumulated duration across all resume runs (call before finalize). */
  setCumulativeDuration(ms: number): void {
    this.cumulativeDurationMs = ms;
  }

  /** Write completion summary */
  async finalize(result: {
    success: boolean;
    status?: string;
    failedTasks: string[];
    blockedTasks: string[];
    totalDuration: number;
  }): Promise<void> {
    const message = result.success
      ? 'Migration completed successfully!'
      : result.status === 'partial'
        ? 'Migration completed partially — quarantined tasks require human handoff.'
        : 'Migration completed with issues.';
    await this.appendEvent(message);
    await this.writeCurrentState();
  }

  private async writeCurrentState(): Promise<void> {
    const projectName = this.projectNameOverride ?? this.inferProjectNameFromPath();
    await this.enqueueWrite(projectName);
  }

  private enqueueWrite(projectName: string): Promise<void> {
    const next = this.writeQueue.then(() => this.write(projectName));
    this.writeQueue = next.catch(() => undefined);
    return next;
  }

  private inferProjectNameFromPath(): string {
    const parts = this.filePath.split('/');
    const migrationIndex = parts.lastIndexOf('migration');
    if (migrationIndex >= 0 && migrationIndex + 1 < parts.length) {
      return parts[migrationIndex + 1] ?? 'unknown';
    }
    return parts[parts.length - 2] ?? 'unknown';
  }

  private async write(projectName: string): Promise<void> {
    const elapsed = formatDuration(Date.now() - this.startTime.getTime());
    const completedTasks = [...this.tasks.values()].filter(t => t.status === 'completed').length;

    let md = `# Migration Progress: ${projectName}\n\n`;
    md += `**Started:** ${this.startTime.toISOString()}\n`;
    md += `**Elapsed:** ${elapsed}\n`;
    if (this.cumulativeDurationMs > Date.now() - this.startTime.getTime()) {
      md += `**Total Cumulative Duration:** ${formatDuration(this.cumulativeDurationMs)}\n`;
    }
    let tokenHeader = `**Token Usage:** ${this.tokenUsage.total.toLocaleString()} tokens`;
    if (this.costUsd !== undefined) {
      tokenHeader += ` | **Cost:** $${this.costUsd.toFixed(4)}`;
    }
    if (this.cacheHitRate !== undefined) {
      tokenHeader += ` | **Cache Hit Rate:** ${(this.cacheHitRate * 100).toFixed(1)}%`;
    }
    md += `${tokenHeader}\n\n`;

    // Token Usage breakdown
    const hasPhaseBreakdown = Object.keys(this.tokenUsage.byPhase).length > 0;
    const hasAgentBreakdown = Object.keys(this.tokenUsage.byAgent).length > 0;
    if (hasPhaseBreakdown || hasAgentBreakdown) {
      md += `## Token Usage\n\n`;
      let totalLine = `**Total:** ${this.tokenUsage.total.toLocaleString()} tokens`;
      if (this.costUsd !== undefined) {
        totalLine += ` | **Cost:** $${this.costUsd.toFixed(4)}`;
      }
      if (this.cacheHitRate !== undefined) {
        totalLine += ` | **Cache Hit Rate:** ${(this.cacheHitRate * 100).toFixed(1)}%`;
      }
      md += `${totalLine}\n\n`;
      if (hasPhaseBreakdown) {
        md += `### By Phase\n\n`;
        md += `| Phase | Tokens |\n`;
        md += `|-------|--------|\n`;
        for (const [phase, tokens] of Object.entries(this.tokenUsage.byPhase)) {
          md += `| ${phase} | ${Number(tokens).toLocaleString()} |\n`;
        }
        md += '\n';
      }
      if (hasAgentBreakdown) {
        md += `### By Agent\n\n`;
        md += `| Agent | Tokens |\n`;
        md += `|-------|--------|\n`;
        for (const [agent, tokens] of Object.entries(this.tokenUsage.byAgent)) {
          md += `| ${agent} | ${Number(tokens).toLocaleString()} |\n`;
        }
        md += '\n';
      }
    }

    // Phase table
    md += `## Phases\n\n`;
    md += `| Phase | Name | Status | Notes |\n`;
    md += `|-------|------|--------|-------|\n`;
    for (const [id, phase] of this.phases) {
      const statusIcon = phase.status === 'completed' ? '✅' : phase.status === 'in-progress' ? '🔄' : phase.status === 'failed' ? '❌' : '⬜';
      const noteParts: string[] = [];
      if (phase.notes) noteParts.push(phase.notes);
      if (phase.exitCode !== undefined) noteParts.push(`exitCode: ${phase.exitCode}`);
      if (phase.stderr) noteParts.push(`stderr: ${phase.stderr.slice(0, 200)}`);
      md += `| ${id} | ${phase.name} | ${statusIcon} ${phase.status} | ${noteParts.join('; ')} |\n`;
    }
    md += '\n';

    // Active agents
    if (this.agentStatuses.size > 0) {
      md += `## Active Agents\n\n`;
      for (const [agent, agentStatus] of this.agentStatuses) {
        md += `- **${agent}**: ${agentStatus}\n`;
      }
      md += '\n';
    }

    if (this.totalEpochs > 0) {
      const startedEpochs = new Set(
        this.epochLifecycle
          .filter((event) => event.milestone === 'started')
          .map((event) => event.epoch),
      );
      const completedEpochs = new Set(
        this.epochLifecycle
          .filter((event) => event.milestone === 'completed')
          .map((event) => event.epoch),
      );
      md += `## Epoch Plan\n\n`;
      md += `**Planned epochs:** ${this.totalEpochs}\n`;
      md += `**Started epochs:** ${startedEpochs.size}\n`;
      md += `**Completed epochs:** ${completedEpochs.size}\n\n`;
      if (this.epochPlan.length > 0) {
        md += `| Epoch | Tasks | Ordered Task IDs |\n`;
        md += `|-------|-------|------------------|\n`;
        for (const epoch of this.epochPlan) {
          md += `| ${epoch.epoch} | ${epoch.taskIds.length} | ${epoch.taskIds.join(', ')} |\n`;
        }
        md += '\n';
      }
    }

    // Task progress bar (Phase 4)
    if (this.totalTasks > 0) {
      md += `## Task Progress\n\n`;
      const migratedTasks = [...this.tasks.values()].filter(t => t.status === 'migrated').length;
      const doneTasks = completedTasks + migratedTasks;
      const pct = this.totalTasks > 0 ? Math.round((doneTasks / this.totalTasks) * 100) : 0;
      const filled = Math.round(pct / 5);
      const empty = 20 - filled;
      const bar = '█'.repeat(filled) + '░'.repeat(empty);
      if (migratedTasks > 0 && migratedTasks !== doneTasks) {
        md += `[${bar}] ${pct}% (${completedTasks} completed, ${migratedTasks} migrated / ${this.totalTasks} tasks)\n\n`;
      } else {
        md += `[${bar}] ${pct}% (${doneTasks}/${this.totalTasks} tasks)\n\n`;
      }

      // Failed/blocked tasks
      const failed = [...this.tasks.entries()].filter(([, t]) => t.status === 'failed');
      const blocked = [...this.tasks.entries()].filter(([, t]) => t.status === 'blocked');

      if (failed.length > 0) {
        md += `### Failed Tasks\n`;
        for (const [id, t] of failed) {
          md += `- **${id}**: ${t.details?.error ?? 'unknown error'}\n`;
        }
        md += '\n';
      }
      if (blocked.length > 0) {
        md += `### Blocked Tasks\n`;
        for (const [id, t] of blocked) {
          md += `- **${id}**: ${t.details?.error ?? 'max retries exceeded'}\n`;
        }
        md += '\n';
      }
    }

    // Event log
    if (this.events.length > 0) {
      md += `## Event Log\n\n`;
      for (const ev of this.events.slice(-50)) { // last 50 events
        md += `- ${ev}\n`;
      }
      md += '\n';
    }

    if (this.epochLifecycle.length > 0) {
      md += `## Epoch Lifecycle\n\n`;
      md += `| Epoch | Milestone | Details |\n`;
      md += `|-------|-----------|---------|\n`;
      for (const ev of this.epochLifecycle) {
        const details: string[] = [];
        if (ev.iteration !== undefined) details.push(`iteration=${ev.iteration}`);
        if (ev.converged !== undefined) details.push(`converged=${ev.converged}`);
        if (ev.remainingFailures !== undefined) details.push(`remainingFailures=${ev.remainingFailures}`);
        md += `| ${ev.epoch} | ${ev.milestone} | ${details.join(', ')} |\n`;
      }
      md += '\n';
    }

    if (this.retryTargets.length > 0) {
      md += `## Retry Targets\n\n`;
      md += `| Scope | Attempt | Task | Wave | Check | Summary |\n`;
      md += `|-------|---------|------|------|-------|---------|\n`;
      for (const retry of this.retryTargets.slice(-100)) {
        md += `| ${retry.scope} | ${retry.attempt}/${retry.maxAttempts} | ${retry.taskId ?? ''} | ${retry.wave ?? ''} | ${retry.check ?? ''} | ${retry.summary} |\n`;
      }
      md += '\n';
    }

    if (this.terminalExhaustion) {
      md += `## Terminal Exhaustion\n\n`;
      md += `- **reasonCode:** ${this.terminalExhaustion.reasonCode}\n`;
      if (this.terminalExhaustion.taskId) {
        md += `- **taskId:** ${this.terminalExhaustion.taskId}\n`;
      }
      if (this.terminalExhaustion.wave !== undefined) {
        md += `- **wave:** ${this.terminalExhaustion.wave}\n`;
      }
      if (this.terminalExhaustion.check) {
        md += `- **check:** ${this.terminalExhaustion.check}\n`;
      }
      if (this.terminalExhaustion.summary) {
        md += `- **summary:** ${this.terminalExhaustion.summary}\n`;
      }
      md += '\n';
    }

    await ensureDir(join(this.filePath, '..'));
    await atomicWrite(this.filePath, md);
  }

}
