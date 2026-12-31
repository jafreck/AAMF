import { join, resolve } from 'node:path';
import type { Spec } from '../config.ts';
import {
  canonical,
  type Plan,
  type SkippedSource,
  type Source,
  type SourceRetrieval,
  type Task,
  type Unit,
} from '../contracts.ts';
import { ensureDir, isExistingFileSync, realpathIfPresent, realpathPath } from '../fs.ts';
import {
  createLoreQueryFacade,
  promoteLoreDatabase,
  runLoreIndexing,
  verifyReusableLore,
} from './lore.ts';
import { validate, validateUnitTasks, type ValidateOptions } from './plan.ts';
import { assignedSnippets } from './snippets.ts';
import {
  assertSelectionMatchesExpected,
  hasPersistedSnapshot,
  parseExpectedBinding,
  readVerifiedFile,
  selection,
  sha256,
  snapshotPathFor,
  SourceIdentityChangedError,
  stageAndPromoteSnapshot,
  type BoundFile,
  type SourceBinding,
} from './snapshot.ts';

export { computeCommunityCycles, readLoreCommunityDetail, readLoreCommunityGraph } from './lore-dashboard.ts';
export {
  isRecoverableLoreError,
  lorePathForRun,
  LoreSnapshotMismatchError,
  loreStructuralDigest,
  promoteLoreDatabase,
} from './lore.ts';
export {
  cleanupOrphans,
  probeSource,
  SourceIdentityChangedError,
  type BoundFile,
  type SourceBinding,
} from './snapshot.ts';

export interface BoundSource extends Source {
  readonly active: boolean;
  readonly manifest: string;
  readonly assetFiles: readonly string[];
  readonly retrieval: SourceRetrieval;
  readFile(file: string, signal: AbortSignal): Promise<BoundFile>;
  release(): Promise<void>;
}

export function isBoundSource(source: Source): source is BoundSource {
  return 'active' in source
    && typeof source.active === 'boolean'
    && 'readFile' in source
    && typeof source.readFile === 'function'
    && 'release' in source
    && typeof source.release === 'function';
}

function assertActiveSource(source: Source): void {
  if (isBoundSource(source) && !source.active) {
    throw new Error('Source snapshot released');
  }
}

export function validatePlan(spec: Spec, source: Source, plan: Plan, options?: ValidateOptions): Plan {
  assertActiveSource(source);
  return validate(spec, source, plan, options);
}

export function validateUnitTaskPlan(
  spec: Spec,
  source: Source,
  plan: Plan,
  unit: Unit,
  input: {
    readonly tasks: readonly Task[];
    readonly skippedSources?: readonly SkippedSource[];
  },
  existingIds: ReadonlySet<string>,
) {
  assertActiveSource(source);
  return validateUnitTasks(spec, source, plan, unit, input, existingIds);
}

function createBoundSource(params: {
  readonly root: string;
  readonly files: readonly string[];
  readonly assetFiles: readonly string[];
  readonly manifest: string;
  readonly fingerprint: string;
  readonly lines: ReadonlyMap<string, number>;
  readonly digests: ReadonlyMap<string, string>;
  readonly executable: readonly string[];
  readonly dbPath: string;
  readonly signal: AbortSignal;
}): BoundSource {
  const {
    root,
    files,
    assetFiles,
    manifest,
    fingerprint,
    lines,
    digests,
    executable,
    dbPath,
    signal,
  } = params;

  let active = true;
  const executableSet = new Set(executable);
  const facade = createLoreQueryFacade({ dbPath, lines, isActive: () => active });

  async function readFile(file: string, readSignal: AbortSignal): Promise<BoundFile> {
    if (!active) throw new Error('Source snapshot released');
    return readVerifiedFile(root, file, digests, executableSet, readSignal);
  }

  function release(): Promise<void> {
    if (!active) return Promise.resolve();
    active = false;
    facade.close();
    return Promise.resolve();
  }

  const bound: BoundSource = {
    root,
    files: Object.freeze([...files]),
    assetFiles: Object.freeze([...assetFiles]),
    fingerprint,
    manifest,
    lines,
    retrieval: facade.retrieval,
    get active() {
      return active;
    },
    communityGraph: options => facade.communityGraph(options),
    resolveCommunity: (communityId, options) => facade.resolveCommunity(communityId, options),
    fileGraph: () => facade.fileGraph(),
    unitGraph: (requestedFiles, ranges, options) => facade.unitGraph(requestedFiles, ranges, options),
    symbolEdgesFor: requestedFiles => facade.symbolEdgesFor(requestedFiles),
    async context(requested, ranges) {
      if (!active) throw new Error('Source snapshot released');
      return assignedSnippets(requested, ranges, lines, async file => {
        signal.throwIfAborted();
        return (await readFile(file, signal)).bytes.toString('utf8');
      });
    },
    readFile,
    release,
  };
  return Object.freeze(bound);
}

export async function reuseSource(
  spec: Spec,
  binding: SourceBinding,
  signal: AbortSignal,
): Promise<BoundSource | null> {
  signal.throwIfAborted();
  const expected = parseExpectedBinding(binding);
  if (!expected) return null;
  const state = await realpathIfPresent(resolve(spec.stateDir));
  if (!state) return null;
  const dbPath = join(state, 'lore.db');
  if (!isExistingFileSync(dbPath)) return null;

  if (!verifyReusableLore(dbPath, expected.data.files, expected.inputs, expected.data.structure)) {
    return null;
  }

  const persistedRoot = snapshotPathFor(state, binding.fingerprint);
  if (!persistedRoot) return null;

  if (await hasPersistedSnapshot(persistedRoot)) {
    const codeFileSet = new Set(expected.data.files);
    const assetFiles = Object.keys(expected.data.inputs).filter(file => !codeFileSet.has(file)).sort();
    return createBoundSource({
      root: persistedRoot,
      files: expected.data.files,
      assetFiles,
      manifest: binding.manifest,
      fingerprint: binding.fingerprint,
      lines: expected.lines,
      digests: expected.inputs,
      executable: expected.data.executable,
      dbPath,
      signal,
    });
  }

  const selected = await selection(spec, true, signal);
  assertSelectionMatchesExpected(selected, expected.data);

  const { captured } = await stageAndPromoteSnapshot({
    state,
    selected,
    signal,
    expected,
    finalize: () => ({ persistedRoot, value: undefined }),
  });

  return createBoundSource({
    root: persistedRoot,
    files: selected.files,
    assetFiles: selected.assetFiles,
    manifest: binding.manifest,
    fingerprint: binding.fingerprint,
    lines: captured.lines,
    digests: captured.digests,
    executable: captured.executable,
    dbPath,
    signal,
  });
}

export async function indexSource(
  spec: Spec,
  signal: AbortSignal,
  expected?: string | SourceBinding,
): Promise<BoundSource> {
  signal.throwIfAborted();
  await ensureDir(resolve(spec.stateDir), 0o700);
  const state = await realpathPath(resolve(spec.stateDir));
  const expectedFingerprint = typeof expected === 'string' ? expected : expected?.fingerprint;
  const expectedParsed = typeof expected === 'object' ? parseExpectedBinding(expected) : null;
  const selected = await selection(spec, false, signal);
  if (expectedParsed) {
    assertSelectionMatchesExpected(selected, expectedParsed.data);
  }
  const dbPath = join(state, 'lore.db');

  const { persistedRoot, captured, value } = await stageAndPromoteSnapshot({
    state,
    selected,
    signal,
    expected: expectedParsed ?? undefined,
    async finalize({ runDir, stagedRoot, captured }) {
      const stagingDb = join(runDir, 'lore.db');
      const digestInfo = await runLoreIndexing(spec, selected, stagedRoot, stagingDb, captured.digests, signal);
      const manifest = canonical({
        files: selected.files,
        inputs: Object.fromEntries(captured.digests),
        lines: Object.fromEntries(captured.lines),
        executable: captured.executable,
        structure: digestInfo.structure,
      });
      const fingerprint = sha256(manifest);
      if (expectedFingerprint && fingerprint !== expectedFingerprint) {
        throw new SourceIdentityChangedError();
      }
      const targetRoot = snapshotPathFor(state, fingerprint);
      if (!targetRoot) throw new Error(`Invalid source fingerprint: ${fingerprint}`);
      return { persistedRoot: targetRoot, value: { stagingDb, manifest, fingerprint } };
    },
    async afterPromote({ value }) {
      await promoteLoreDatabase(value.stagingDb, dbPath);
    },
  });

  return createBoundSource({
    root: persistedRoot,
    files: selected.files,
    assetFiles: selected.assetFiles,
    manifest: value.manifest,
    fingerprint: value.fingerprint,
    lines: captured.lines,
    digests: captured.digests,
    executable: captured.executable,
    dbPath,
    signal,
  });
}
