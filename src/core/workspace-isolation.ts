import { access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { isPathInsideRoot } from './target-change-set.js';

export class WorkspaceIsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceIsolationError';
  }
}

export type IsolationEnforcementMode =
  | 'os-sandbox'
  | 'tool-restricted-no-shell'
  | 'custom-enforced-backend';

/**
 * Policy attached to an isolated task worker invocation so the launcher and
 * backend can verify and enforce filesystem confinement without relying on
 * prompt-only instructions or bare cwd changes.
 */
export interface WorkspaceIsolationPolicy {
  /** Must be true to activate fail-closed isolation checks. */
  enforced: true;
  /** Private workspace root directory owned by this worker. */
  workspaceRoot: string;
  /** Private materialized target directory inside workspaceRoot. */
  workspaceTargetDir: string;
  /** Private artifacts/context directory inside workspaceRoot. */
  workspaceArtifactsDir: string;
  /** Canonical user target outputPath that MUST NOT be written by this worker. */
  canonicalTargetRoot: string;
  /** Source codebase root allowed read-only (never writable by worker). */
  readOnlySourceRoot?: string;
  /** Strip shared `aamf-kb-target` MCP server so worker never sees canonical target KB. */
  disableSharedTargetKb: boolean;
  /** Whether this worker requires shell execution (`execute` capability). */
  requiresShellExecution: boolean;
  /** Optional explicit enforcement mechanism when an OS sandbox or custom backend is active. */
  enforcementMode?: IsolationEnforcementMode;
}

/** Escape a path for macOS Seatbelt `(subpath "...")` rules. */
function escapeSeatbeltString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

/**
 * Build a macOS Seatbelt (`sandbox-exec`) profile that permits normal process
 * execution and reads (including read-only source), allows writes inside the
 * private workspace root, and explicitly DENIES all file writes/deletes/renames
 * inside the canonical target root and read-only source root.
 */
export function buildMacOsSandboxProfile(options: {
  workspaceRoot: string;
  canonicalTargetRoot: string;
  readOnlySourceRoot?: string;
}): string {
  const canonicalAbs = resolve(options.canonicalTargetRoot);
  const workspaceAbs = resolve(options.workspaceRoot);
  const lines = [
    '(version 1)',
    '(allow default)',
    `(deny file-write* (subpath "${escapeSeatbeltString(canonicalAbs)}"))`,
  ];
  if (options.readOnlySourceRoot) {
    const sourceAbs = resolve(options.readOnlySourceRoot);
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(sourceAbs)}"))`);
  }
  // Explicitly allow writes in the private workspace root (must not be inside canonicalTargetRoot)
  if (isPathInsideRoot(canonicalAbs, workspaceAbs)) {
    throw new WorkspaceIsolationError(
      `Isolated workspace root "${workspaceAbs}" must not reside inside canonical target root "${canonicalAbs}".`,
    );
  }
  lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(workspaceAbs)}"))`);
  return lines.join('\n') + '\n';
}

/** Detect whether macOS `/usr/bin/sandbox-exec` is available on this host. */
export async function isMacOsSandboxAvailable(): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  try {
    await access('/usr/bin/sandbox-exec', fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate that a backend + invocation configuration has an enforceable
 * workspace isolation path. Fails closed with an actionable error whenever
 * isolation would rely only on prompt instructions or bare `cwd` changes.
 */
export function assertBackendIsolationEnforceable(options: {
  backendName: string;
  policy: WorkspaceIsolationPolicy;
  allowAllPathsEnabled?: boolean;
  shellToolsEnabled: boolean;
  supportsEnforcedIsolation?: boolean;
  /**
   * Must be set ONLY by a backend that actually wraps the spawned child process
   * inside an OS kernel write-sandbox (e.g. sandbox-exec / bwrap). Never trust
   * `policy.enforcementMode === 'os-sandbox'` as a label alone.
   */
  sandboxWrapped?: boolean;
}): void {
  const {
    backendName,
    policy,
    allowAllPathsEnabled,
    shellToolsEnabled,
    supportsEnforcedIsolation,
    sandboxWrapped,
  } = options;

  const canonicalAbs = resolve(policy.canonicalTargetRoot);
  const workspaceAbs = resolve(policy.workspaceRoot);
  const workspaceTargetAbs = resolve(policy.workspaceTargetDir);
  if (
    canonicalAbs === workspaceTargetAbs ||
    isPathInsideRoot(canonicalAbs, workspaceAbs) ||
    isPathInsideRoot(canonicalAbs, workspaceTargetAbs)
  ) {
    throw new WorkspaceIsolationError(
      `Isolated workspace "${workspaceTargetAbs}" overlaps canonical target "${canonicalAbs}". ` +
      'Workers must materialize into a private managed directory outside target.outputPath.',
    );
  }

  // Custom/deterministic test or sandboxed backends that explicitly enforce isolation
  if (supportsEnforcedIsolation && policy.enforcementMode === 'custom-enforced-backend') {
    return;
  }

  // Never trust `enforcementMode === 'os-sandbox'` as a policy label alone:
  // require actual verifiable OS sandbox wrapping (`sandboxWrapped === true`).
  if (sandboxWrapped || policy.enforcementMode === 'os-sandbox') {
    if (!sandboxWrapped) {
      throw new WorkspaceIsolationError(
        `Backend "${backendName}" requested enforcementMode="os-sandbox", but the active launcher/backend ` +
        'does not wrap spawned CLI subprocesses in an OS write-sandbox. Refusing to trust an unenforced policy label; ' +
        'use enforcementMode="tool-restricted-no-shell" on Copilot or switch to pipeline.migration.epochs.scheduler="staged".',
      );
    }
    if (allowAllPathsEnabled) {
      throw new WorkspaceIsolationError(
        `Backend "${backendName}" cannot enable --allow-all-paths in isolated worker mode even with OS sandboxing.`,
      );
    }
    return;
  }

  if (backendName === 'copilot') {
    if (allowAllPathsEnabled) {
      throw new WorkspaceIsolationError(
        'Isolated worker mode cannot run Copilot backend with --allow-all-paths enabled. ' +
        'Disable allowAllPaths and either run without shell execution or use an OS write-sandbox; ' +
        'otherwise use pipeline.migration.epochs.scheduler="staged".',
      );
    }
    if (shellToolsEnabled) {
      throw new WorkspaceIsolationError(
        'Isolated worker mode requires an enforceable isolation path for Copilot backend when shell execution is enabled. ' +
        'Changing CLI cwd and adding prompt instructions cannot prevent shell writes to canonical target paths. ' +
        'Use an OS write-sandbox, disable shell execution for the worker, or switch to pipeline.migration.epochs.scheduler="staged".',
      );
    }
    return;
  }

  if (backendName === 'claude') {
    throw new WorkspaceIsolationError(
      'Claude Code backend does not provide enforceable CLI filesystem-path confinement (Write/Edit/Bash can target arbitrary absolute paths). ' +
      'Isolated worker mode fails closed on Claude Code without an OS write-sandbox. ' +
      'Use an OS write-sandbox or switch to pipeline.migration.epochs.scheduler="staged".',
    );
  }

  if (!supportsEnforcedIsolation) {
    throw new WorkspaceIsolationError(
      `Backend "${backendName}" does not advertise an enforceable workspace isolation path. ` +
      'Refusing to run isolated workers without verifiable write confinement; use pipeline.migration.epochs.scheduler="staged".',
    );
  }
}

/**
 * Rebase a single string path from `canonicalTargetRoot` into `workspaceTargetDir`.
 * Paths outside `canonicalTargetRoot` (such as read-only source paths) are returned unchanged.
 */
export function rebaseTargetPathString(
  value: string,
  canonicalTargetRoot: string,
  workspaceTargetDir: string,
): string {
  if (!value || !isAbsolute(value)) return value;
  const canonicalAbs = resolve(canonicalTargetRoot);
  const candidateAbs = resolve(value);
  if (candidateAbs === canonicalAbs) {
    return resolve(workspaceTargetDir);
  }
  if (isPathInsideRoot(canonicalAbs, candidateAbs)) {
    const rel = relative(canonicalAbs, candidateAbs);
    return resolve(workspaceTargetDir, rel);
  }
  return value;
}

/**
 * Deeply rebase any string values inside a JSON-compatible payload object/array
 * that reference `canonicalTargetRoot` so workers never receive canonical target
 * paths in context payloads.
 */
export function rebasePayloadForWorkspace<T>(
  value: T,
  canonicalTargetRoot: string,
  workspaceTargetDir: string,
): T {
  const canonicalAbs = resolve(canonicalTargetRoot);
  const workspaceAbs = resolve(workspaceTargetDir);
  const canonicalPrefix = canonicalAbs.endsWith(sep) ? canonicalAbs : `${canonicalAbs}${sep}`;
  const workspacePrefix = workspaceAbs.endsWith(sep) ? workspaceAbs : `${workspaceAbs}${sep}`;

  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const exact = rebaseTargetPathString(node, canonicalAbs, workspaceAbs);
      if (exact !== node) return exact;
      // Also rebase embedded absolute canonicalTargetRoot references inside multi-line strings/commands
      if (node.includes(canonicalPrefix)) {
        return node.replaceAll(canonicalPrefix, workspacePrefix);
      }
      return node;
    }
    if (Array.isArray(node)) {
      return node.map(item => walk(item));
    }
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        out[k] = walk(v);
      }
      return out;
    }
    return node;
  };

  return walk(value) as T;
}
