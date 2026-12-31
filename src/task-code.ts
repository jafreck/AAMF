import { database, type Spec } from './config.ts';
import { DomainError } from './contracts.ts';
import { readBoundedPreview } from './fs.ts';
import type {
  CodeFileContent,
  TaskCodeFileResponse,
  TaskCodePayload,
  TaskTargetEntry,
} from './observability/model.ts';
import { queryRun, readTaskContext, runAvailability } from './state/read-model.ts';
import { openGit, type Git } from './workspace/index.ts';

export interface TaskCodeAdapters {
  readonly git?: Git;
}

const MAX_CODE_PREVIEW_BYTES = 256 * 1024;

function decodePreviewBuffer(filePath: string, raw: Buffer | null, alreadyTruncated = false): CodeFileContent {
  if (raw === null) {
    return { path: filePath, content: null, missing: true, binary: false, truncated: false };
  }
  const sample = raw.subarray(0, Math.min(raw.length, 8192));
  if (sample.includes(0)) {
    return { path: filePath, content: null, missing: false, binary: true, truncated: false };
  }
  const truncated = alreadyTruncated || raw.length > MAX_CODE_PREVIEW_BYTES;
  const slice = raw.length > MAX_CODE_PREVIEW_BYTES ? raw.subarray(0, MAX_CODE_PREVIEW_BYTES) : raw;
  return { path: filePath, content: slice.toString('utf8'), missing: false, binary: false, truncated };
}

async function readSourcePreviewFile(sourceRoot: string, relPath: string): Promise<CodeFileContent> {
  const preview = await readBoundedPreview(sourceRoot, relPath, MAX_CODE_PREVIEW_BYTES);
  if (preview === null) {
    return { path: relPath, content: null, missing: true, binary: false, truncated: false };
  }
  return decodePreviewBuffer(relPath, preview.bytes, preview.truncated);
}

function loadTaskCodeRecord(spec: Spec, taskId: string) {
  const file = database(spec);
  if (runAvailability(file) !== 'ready') throw new DomainError('bad_request', 'No run exists');
  const context = queryRun(file, db => readTaskContext(db, taskId));
  if (!context) throw new DomainError('not_found', `Unknown task: ${taskId}`);
  return context;
}

export async function readTaskCode(
  spec: Spec,
  taskId: string,
  adapters: TaskCodeAdapters = {},
): Promise<TaskCodePayload> {
  const data = loadTaskCodeRecord(spec, taskId);
  const commitSha = data.task.commitSha;

  if (!commitSha) {
    return {
      taskId: data.task.id,
      unitId: data.task.unitId,
      status: data.task.status,
      description: data.task.description,
      baseCommit: data.task.baseCommit,
      commitSha: null,
      sources: [...data.task.sources],
      targets: data.task.paths.map(filePath => ({ path: filePath, change: 'planned' })),
    };
  }

  await using git = adapters.git ?? await openGit(spec, data.runId, { readOnly: true });
  const headRev = await git.resolveCommit(commitSha);
  const baseRev = await git.parentCommit(headRev.commit);
  const changedMap = baseRev
    ? await git.changedStatus(baseRev, headRev)
    : new Map<string, 'added' | 'modified' | 'deleted'>();
  const unchangedPlanned = data.task.paths.filter(filePath => !changedMap.has(filePath));
  const existingPlanned = unchangedPlanned.length
    ? new Set(await git.listFiles(headRev, unchangedPlanned))
    : new Set<string>();
  const targetPathSet = new Set<string>(data.task.paths);
  for (const item of changedMap.keys()) targetPathSet.add(item);

  const targets: TaskTargetEntry[] = [...targetPathSet].sort().map(filePath => {
    const status = changedMap.get(filePath);
    if (status) return { path: filePath, change: status };
    return { path: filePath, change: existingPlanned.has(filePath) ? 'modified' : 'planned' };
  });

  return {
    taskId: data.task.id,
    unitId: data.task.unitId,
    status: data.task.status,
    description: data.task.description,
    baseCommit: baseRev?.commit ?? null,
    commitSha: headRev.commit,
    sources: [...data.task.sources],
    targets,
  };
}

export async function readTaskCodeFile(
  spec: Spec,
  taskId: string,
  side: 'source' | 'target',
  filePath: string,
  adapters: TaskCodeAdapters = {},
): Promise<TaskCodeFileResponse> {
  const data = loadTaskCodeRecord(spec, taskId);
  if (side === 'source') {
    if (!data.task.sources.includes(filePath)) {
      throw new DomainError('not_found', `Unknown source file for task ${taskId}: ${filePath}`);
    }
    return { file: await readSourcePreviewFile(spec.source.path, filePath), diff: null };
  }

  const commitSha = data.task.commitSha;
  if (!commitSha) {
    if (!data.task.paths.includes(filePath)) {
      throw new DomainError('not_found', `Unknown target file for task ${taskId}: ${filePath}`);
    }
    return {
      file: { path: filePath, content: null, missing: true, binary: false, truncated: false },
      diff: '',
    };
  }

  await using git = adapters.git ?? await openGit(spec, data.runId, { readOnly: true });
  const headRev = await git.resolveCommit(commitSha);
  const baseRev = await git.parentCommit(headRev.commit);
  const allowed = new Set<string>(data.task.paths);
  if (baseRev) {
    for (const changed of await git.changed(baseRev, headRev)) allowed.add(changed);
  }
  if (!allowed.has(filePath)) {
    throw new DomainError('not_found', `Unknown target file for task ${taskId}: ${filePath}`);
  }
  const [raw, diff] = await Promise.all([
    git.readFile(headRev, filePath),
    baseRev ? git.diff(baseRev, headRev, [filePath]) : Promise.resolve(''),
  ]);
  return { file: decodePreviewBuffer(filePath, raw), diff };
}
