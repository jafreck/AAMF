/**
 * Explicit operator export: point a Git branch at a checkpoint recorded in run.db.
 *
 * The export journal is independent of migration state. Branches are
 * delivery destinations; resume and rewind read run.db only.
 *
 * @module pipeline/runtime/export
 */

import type { MigrationSpec } from '../../spec/index.js';
import { GitWorkspaceRepo, type ExportResult, type GitWorkspaceRepoOptions } from '../../workspace/git-repo.js';
import { RunLedger } from '../../workspace/run-ledger.js';
import type { RuntimeResourceOptions } from './resources.js';

/** `head`, `safe:<name>`, `unit:<id>` (current unit version) or `unit:<id>@v<N>`. */
export type ExportSource =
  | { readonly kind: 'head' }
  | { readonly kind: 'safe-point'; readonly name: string }
  | { readonly kind: 'unit'; readonly unitId: string; readonly version?: number };

export interface ExportOptions {
  readonly ref: string;
  readonly expectedOld?: string;
}

export interface ExportOperationResult extends ExportResult {
  readonly source: string;
}

export function parseExportSource(raw: string): ExportSource {
  if (raw === 'head') return { kind: 'head' };
  if (raw.startsWith('safe:') && raw.length > 5) return { kind: 'safe-point', name: raw.slice(5) };
  const unit = /^unit:([^@]+)(?:@v(\d+))?$/.exec(raw);
  if (unit) return { kind: 'unit', unitId: unit[1]!, ...(unit[2] ? { version: Number(unit[2]) } : {}) };
  throw new Error(`Invalid export source "${raw}" (expected head, safe:<name>, unit:<id> or unit:<id>@v<N>)`);
}

export async function executeExportOperation(input: {
  readonly runId: string;
  readonly spec: MigrationSpec;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly runtimeOptions: RuntimeResourceOptions;
  readonly source: string;
  readonly options: ExportOptions;
}): Promise<ExportOperationResult> {
  const source = parseExportSource(input.source);
  const ledger = new RunLedger(input.dbPath, input.runtimeOptions.ledger);
  try {
    const { commitOid, generation } = ledger.readSnapshot(() => {
      const meta = ledger.getRunMeta();
      if (!meta) throw new Error('Run ledger is uninitialized');
      if (meta.runId !== input.runId) throw new Error(`Ledger belongs to run ${meta.runId}, not ${input.runId}`);
      return { commitOid: resolveCommit(ledger, source, meta.activeCommit), generation: meta.generation };
    });
    const repoOptions: GitWorkspaceRepoOptions = {
      targetRoot: input.spec.target.outputPath,
      stateDir: input.stateDir,
      runId: input.runId,
      autoInit: false,
    };
    const gitRepo = input.runtimeOptions.createGitRepo?.(repoOptions) ?? new GitWorkspaceRepo(repoOptions);
    const request = { ...input.options, commitOid };
    const exportId = ledger.recordExportRequest({ ...request, generation, source: input.source });
    const result = await gitRepo.exportRef(request);
    try {
      ledger.confirmExport(exportId, result);
    } catch (error) {
      throw new Error(`Git export to ${result.ref} succeeded, but could not confirm export ${exportId} in run.db`, { cause: error });
    }
    return { ...result, source: input.source };
  } finally {
    ledger.close();
  }
}

function resolveCommit(ledger: RunLedger, source: ExportSource, head: string): string {
  switch (source.kind) {
    case 'head':
      return head;
    case 'safe-point': {
      const safePoint = ledger.getSafePoint(source.name);
      if (!safePoint) throw new Error(`Unknown safe point "${source.name}"`);
      return safePoint.commitOid;
    }
    case 'unit': {
      const oid = source.version === undefined
        ? ledger.getUnitTip(source.unitId)
        : ledger.getUnitVersion(source.unitId, source.version);
      if (!oid) throw new Error(`Unit ${source.unitId}${source.version === undefined ? '' : ` v${source.version}`} has no recorded commit`);
      return oid;
    }
  }
}
