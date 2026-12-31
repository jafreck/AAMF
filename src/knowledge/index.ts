import { mkdir, realpath } from 'node:fs/promises';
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
import { isExistingFileSync, realpathIfPresent, withTempDir } from '../fs.ts';
import { promoteWalDatabase } from '../sqlite.ts';
import {
  createLoreQueryFacade,
  runLoreIndexing,
  verifyReusableLore,
} from './lore.ts';
import { validate, validateUnitTasks, type ValidateOptions } from './plan.ts';
import { assignedSnippets } from './snippets.ts';
import {
  assertSelectionMatchesExpected,
  capture,
  hasPersistedSnapshot,
  parseExpectedBinding,
  promoteSnapshot,
  readVerifiedFile,
  selection,
  sha256,
  snapshotPathFor,
  SourceIdentityChangedError,
  type BoundFile,
  type SourceBinding,
} from './snapshot.ts';

export { computeCommunityCycles, readLoreCommunityDetail, readLoreCommunityGraph } from './lore-dashboard.ts';
export { lorePathForRun, loreStructuralDigest } from './lore.ts';
export {
  cleanupOrphans,
  probeSource,
  SourceIdentityChangedError,
  type BoundFile,
  type SourceBinding,
} from './snapshot.ts';

const boundSourceBrand = Symbol('BoundSource');

export interface BoundSource extends Source {
  readonly [boundSourceBrand]: true;
  readonly active: boolean;
  readonly manifest: string;
  readonly assetFiles: readonly string[];
  readonly retrieval: SourceRetrieval;
  readFile(file: string, signal: AbortSignal): Promise<BoundFile>;
  release(): void;
}

export function isBoundSource(source: Source): source is BoundSource {
  return boundSourceBrand in source;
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
  const { close: closeFacade, ...loreQueries } = createLoreQueryFacade({ dbPath, lines, isActive: () => active });

  async function readFile(file: string, readSignal: AbortSignal): Promise<BoundFile> {
    if (!active) throw new Error('Source snapshot released');
    return readVerifiedFile(root, file, digests, executableSet, readSignal);
  }

  function release(): void {
    if (!active) return;
    active = false;
    closeFacade();
  }

  const bound: BoundSource = {
    [boundSourceBrand]: true,
    root,
    files: Object.freeze([...files]),
    assetFiles: Object.freeze([...assetFiles]),
    fingerprint,
    manifest,
    lines,
    ...loreQueries,
    get active() {
      return active;
    },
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

  const captured = await withTempDir(state, 'source-', async runDir => {
    const stagedRoot = join(runDir, 'snapshot');
    await mkdir(stagedRoot, { recursive: true, mode: 0o700 });
    const result = await capture(selected, stagedRoot, signal, expected);
    await promoteSnapshot(stagedRoot, persistedRoot);
    return result;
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
  await mkdir(resolve(spec.stateDir), { recursive: true, mode: 0o700 });
  const state = await realpath(resolve(spec.stateDir));
  const expectedFingerprint = typeof expected === 'string' ? expected : expected?.fingerprint;
  const expectedParsed = typeof expected === 'object' ? parseExpectedBinding(expected) : null;
  const selected = await selection(spec, false, signal);
  if (expectedParsed) {
    assertSelectionMatchesExpected(selected, expectedParsed.data);
  }
  const dbPath = join(state, 'lore.db');

  const indexed = await withTempDir(state, 'source-', async runDir => {
    const stagedRoot = join(runDir, 'snapshot');
    await mkdir(stagedRoot, { recursive: true, mode: 0o700 });
    const captured = await capture(selected, stagedRoot, signal, expectedParsed ?? undefined);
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
    const persistedRoot = snapshotPathFor(state, fingerprint);
    if (!persistedRoot) throw new Error(`Invalid source fingerprint: ${fingerprint}`);
    await promoteSnapshot(stagedRoot, persistedRoot);
    await promoteWalDatabase(stagingDb, dbPath);
    return { persistedRoot, captured, manifest, fingerprint };
  });

  return createBoundSource({
    root: indexed.persistedRoot,
    files: selected.files,
    assetFiles: selected.assetFiles,
    manifest: indexed.manifest,
    fingerprint: indexed.fingerprint,
    lines: indexed.captured.lines,
    digests: indexed.captured.digests,
    executable: indexed.captured.executable,
    dbPath,
    signal,
  });
}
