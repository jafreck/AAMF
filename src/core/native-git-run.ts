import { createHash, randomUUID } from 'node:crypto';
import { readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { OwnershipBlocker } from '../agents/scenarios/common.js';
import type { TransactionJournalEntry } from './target-change-set.js';
import { canonicalizeTargetPath } from './run-lock.js';
import {
  NativeWorktrees, below, digest, directoryIdentity, gitLine, insist, installOnce, nativeGit, pointsTo, registrations,
  regular, safeDirectory, statOrMissing, withCheckoutGuards,
} from './native-git-worktrees.js';

export interface GitPoint { commit: string; tree: string }
export interface EpochTip extends GitPoint { epoch: number; plan: string; generation: string; verifiedCommit: string }
export interface SavedTask { baseCommit: string; baseTree: string; tree: string; ownershipBlocker?: OwnershipBlocker }
export interface NativeGitRunOptions {
  targetRoot: string; stateDir: string; projectName: string; authorName: string; authorEmail: string; autoInit: boolean;
}

const text = z.string().min(1).refine(s => !s.includes('\0'));
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const index = z.number().int().nonnegative();
const ids = z.array(text).refine(list => new Set(list).size === list.length, 'duplicate identifiers');
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const completion = z.strictObject({
  executionId: text, flowId: text, ownerPhase: index.max(8), subflowKey: text.optional(),
}).refine(ref => ref.executionId.startsWith(`${ref.flowId}/`), 'foreign execution reference');
const blocker = z.strictObject({ entryPoint: text, reason: text, facadeFile: text, relatedFiles: z.array(text).optional() });
// Legacy optional schemas retained so already-committed Git frames in paused runs
// recorded before oracle.stubContractWitnesses was removed still validate on read.
const legacyStubContract = z.strictObject({
  taskId: text, originTreeOid: oid, witness: z.strictObject({
    sha256, modules: z.record(text, z.record(text, text)),
  }).optional(),
});
const accepted = z.strictObject({
  version: z.literal(2), scopeId: text, createdAt: text.refine(s => Number.isFinite(Date.parse(s))),
  status: z.literal('accepted'), baselineTree: oid, candidateTree: oid, changedPaths: ids, taskIds: ids,
  executionScopePrefix: text.optional(), executionScopePrefixes: ids.optional(), completionRef: completion.optional(),
  gitFingerprint: z.strictObject({
    isGitRepo: z.literal(true), headSha: oid, headFile: text.nullable().optional(),
    refsSha256: text.nullable().optional(), indexSha256: text.nullable().optional(), indexEntriesV1: text.optional(),
  }),
  targetPath: text.optional(),
  publication: z.strictObject({
    required: z.boolean(), commitMessage: z.string(), allowEmpty: z.boolean(), acceptedIndexEntriesV1: text.optional(),
  }).optional(),
  provisional: z.strictObject({
    kind: z.enum(['task', 'repair']), epochIndex: index, planFingerprint: text, intendedTree: oid,
    executionRefs: z.array(completion),
    // Legacy optional field tolerated on existing Git commit frames; never written on new receipts.
    stubContract: legacyStubContract.optional(),
    operationId: text.optional(), repairId: text.optional(),
    validationPaths: ids.optional(), wiringPaths: ids.optional(), revalidatedReceiptIds: ids.optional(),
    historicalTaskIds: ids.optional(), deferredHistoricalTaskIds: ids.optional(),
  }).optional(),
  epochSeal: z.strictObject({
    epochIndex: index, planFingerprint: text, integratedTreeOid: oid, candidateTreeOid: oid,
    receipts: z.array(z.strictObject({ taskId: text, receiptId: text })), reverifiedTaskIds: ids,
    workspaceRegression: z.strictObject({ treeOid: oid, taskIds: ids }).optional(),
    // Legacy optional field tolerated on existing Git commit frames; never written on new seals.
    stubContractChecks: z.record(text, z.strictObject({ originTreeOid: oid, verifierSha256: sha256.optional() })).optional(),
  }).optional(),
});
type Accepted = z.infer<typeof accepted>;
function receiptImage(entry: TransactionJournalEntry): Accepted {
  // Optional undefined fields in the in-memory journal are absent on the JSON wire.
  return accepted.parse(JSON.parse(JSON.stringify(entry)));
}
const epochFields = { epoch: index, plan: text, generation: z.uuid(), verifiedCommit: oid };
const frame = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('root') }),
  z.strictObject({ kind: z.literal('snapshot') }),
  z.strictObject({ kind: z.literal('task-graph'), digest: sha256 }),
  z.strictObject({ kind: z.literal('epoch'), ...epochFields, taskGraph: oid.optional() }),
  z.strictObject({ kind: z.literal('integration'), ...epochFields, base: oid, entry: accepted }),
  z.strictObject({ kind: z.literal('candidate'), ...epochFields, baseCommit: oid, baseTree: oid, taskId: text,
    contextHash: text, ownershipBlocker: blocker.optional() }),
  z.strictObject({ kind: z.literal('rewind'), ...epochFields, base: oid, marker: oid, operationId: text }),
  z.strictObject({ kind: z.literal('verified'), base: oid, integrated: oid, cursor: oid, entry: accepted }),
]);
type Frame = z.infer<typeof frame>;
type Publication = Extract<Frame, { kind: 'verified' }>;
type Rewind = Extract<Frame, { kind: 'rewind' }>;
const envelope = z.strictObject({ version: z.literal(1), run: z.uuid(), data: frame });
const locatorSchema = z.strictObject({
  version: z.literal(1), run: z.uuid(), target: text, state: text, gitDir: text, gitIdentity: text,
  targetIdentity: text, project: text, authorName: text, authorEmail: text, createdAt: z.iso.datetime(),
  format: z.enum(['sha1', 'sha256']), initial: oid,
});
type Locator = z.infer<typeof locatorSchema>;
type Repository = Pick<Locator, 'target' | 'gitDir' | 'gitIdentity' | 'targetIdentity' | 'format'> & { admin: string };
interface Commit extends GitPoint { parents: string[]; raw: string; message: string }
interface Chain {
  tip: EpochTip; marker: string; members: Map<string, string>;
  live: Map<string, Accepted>;
  entries: Array<{ commit: string; parent: string; entry: Accepted }>;
}
interface State {
  refs: Map<string, string>; v: GitPoint; mirror: string; i: string; cursor: string; chain?: Chain;
  history: Accepted[]; pending?: { sha: string; data: Publication }; rewind?: { sha: string; data: Rewind };
}
const locatorName = 'native-git-run.json';

function fields(tip: EpochTip) {
  return { epoch: tip.epoch, plan: tip.plan, generation: tip.generation, verifiedCommit: tip.verifiedCommit };
}
function sameEpoch(a: ReturnType<typeof fields>, b: ReturnType<typeof fields>): boolean {
  return a.epoch === b.epoch && a.plan === b.plan && a.generation === b.generation && a.verifiedCommit === b.verifiedCommit;
}
function sameIds(a: string[], b: string[]): boolean { return isDeepStrictEqual([...a].sort(), [...b].sort()); }
function blankTree(format: Locator['format']): string { return createHash(format).update('tree 0\0').digest('hex'); }

function validateOptions(options: NativeGitRunOptions): void {
  insist(!!options.projectName && [options.authorName, options.authorEmail].every(s => s.trim() === s && s && !/[<>\r\n\0]/.test(s)),
    'invalid project or Git identity');
  const target = resolve(options.targetRoot), state = resolve(options.stateDir);
  insist(target !== state && !below(state, target) && !below(target, state) &&
    !/[\r\n\0]/.test(target + state), 'target and runtime state must be distinct, non-overlapping directories');
}

async function repository(target: string, state: string, create: boolean): Promise<Repository> {
  insist(await safeDirectory(target, create), `missing target repository: ${target}`);
  const marker = await statOrMissing(join(target, '.git'));
  if (!marker) {
    insist(create && !(await readdir(target)).length, 'target is not a Git worktree; auto-init requires an empty directory');
    await nativeGit(['init', '--quiet', '--template=', '--initial-branch=main', '--', target]);
  } else insist(marker.isFile() || marker.isDirectory(), 'target .git marker is not a regular Git directory or gitfile');
  const out = await nativeGit(['-C', target, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir',
    '--git-common-dir', '--show-object-format', '--is-bare-repository']);
  const [top, admin, common, format, bare] = out.trimEnd().split('\n');
  insist(top === target && bare === 'false' && admin && common && (format === 'sha1' || format === 'sha256'), 'incompatible target Git repository');
  const gitDir = await realpath(common);
  insist(common === gitDir && await safeDirectory(admin) && await safeDirectory(gitDir), 'noncanonical repository administration path');
  const refFormat = (await nativeGit([`--git-dir=${gitDir}`, 'config', '--get', 'extensions.refStorage'], undefined, 1)).trimEnd();
  insist(!refFormat || refFormat === 'files', 'native worktree and publication guards require the files Git reference backend');
  const registered = await registrations(gitDir);
  insist(registered.filter(w => w.path === target).length === 1, 'target is not a registered checkout of its claimed repository');
  insist(registered[0]?.branch || registered[0]?.detached, 'publication requires a non-bare primary checkout');
  // Parse the symbolic HEAD guard without locking or changing anything. An older
  // Git must fail before any paid work, not at the first public-branch update.
  await nativeGit([`--git-dir=${gitDir}`, 'update-ref', '--no-deref', '--stdin'], 'start\nsymref-verify HEAD\nabort\n');
  if (marker?.isFile()) {
    const pointer = gitLine(await regular(join(target, '.git')));
    insist(below(join(gitDir, 'worktrees'), admin) && pointer.startsWith('gitdir: ') &&
      pointsTo(target, pointer.slice(8), admin) && pointsTo(admin, gitLine(await regular(join(admin, 'gitdir'))), join(target, '.git')),
    'target gitfile does not match the registered worktree backlink');
  } else insist(admin === join(target, '.git') && admin === gitDir, 'incompatible target Git administration directory');
  insist(state !== gitDir && !below(gitDir, state) && !below(state, gitDir) && !registered.some(w => w.path === state || below(w.path, state)),
    'runtime state must be outside operator checkouts and the common Git directory');
  return { target, gitDir, admin, format, gitIdentity: await directoryIdentity(gitDir), targetIdentity: await directoryIdentity(target) };
}

function subject(data: Frame): string {
  const label = data.kind === 'verified' ? data.entry.publication?.commitMessage || `aamf: ${data.entry.scopeId}` : `aamf: private ${data.kind}`;
  return label.split(/[\r\n]/, 1)[0]!;
}

function commitImage(loc: Pick<Locator, 'run' | 'authorName' | 'authorEmail' | 'createdAt'>, data: Frame, tree: string, parents: string[]): string {
  const date = 'entry' in data ? data.entry.createdAt : loc.createdAt;
  const identity = `${loc.authorName} <${loc.authorEmail}> ${Math.floor(Date.parse(date) / 1000)} +0000`;
  const wire = JSON.stringify({ version: 1, run: loc.run, data }, (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
  return [`tree ${tree}`, ...parents.map(p => `parent ${p}`), `author ${identity}`, `committer ${identity}`, '', subject(data), '', wire, ''].join('\n');
}

/** Git objects hold the evidence. A locator only pins the repository, identity and starting object. */
export class NativeGitRun {
  readonly gitDir: string;
  readonly targetRoot: string;
  readonly controlDir: string;
  readonly verifiedRef: string;
  readonly runId: string;
  readonly emptyTreeOid: string;
  private readonly ns: string;
  private readonly zero: string;
  private readonly worktrees: NativeWorktrees;
  private readonly objects = new Map<string, Commit>();
  private readonly decoded = new Map<string, Frame>();
  private readonly diffs = new Map<string, string[]>();
  private readonly checkedPublic = new Map<string, { epochRef?: string; rewindRef?: string }>();

  private constructor(private readonly loc: Locator) {
    this.gitDir = loc.gitDir;
    this.targetRoot = loc.target;
    this.controlDir = join(loc.state, 'native-worktrees', 'control');
    this.runId = loc.run;
    const slug = loc.project.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'project';
    this.verifiedRef = `refs/heads/migration/${slug}-${loc.run}`;
    this.ns = `refs/aamf/runs/${loc.run}`;
    this.emptyTreeOid = blankTree(loc.format);
    this.zero = '0'.repeat(this.emptyTreeOid.length);
    this.worktrees = new NativeWorktrees(loc.state, loc.gitDir, loc.run);
  }

  private get iRef(): string { return `${this.ns}/integrated`; }
  private get vRef(): string { return `${this.ns}/verified`; }
  private get cursorRef(): string { return `${this.ns}/cursor`; }
  private get graphRef(): string { return `${this.ns}/task-graph`; }
  private get firstEpochRef(): string { return `${this.ns}/first-epoch`; }
  private publicationRef(parent: string): string { return `${this.ns}/publications/${parent}`; }
  private epochRef(tip: Pick<EpochTip, 'epoch' | 'generation'>): string { return `${this.ns}/epochs/${tip.epoch}/${tip.generation}`; }
  private rewindRef(generation: string): string { return `${this.ns}/rewinds/${generation}`; }
  private get readyFile(): string { return join(this.loc.state, 'native-git-initialized'); }

  /** Check placement before even the first runtime log or lock is created. */
  static async checkRuntimeLayout(options: NativeGitRunOptions, runtimeRoot: string, sourcePath: string): Promise<void> {
    validateOptions(options);
    await safeDirectory(options.stateDir);
    await safeDirectory(options.targetRoot);
    const [target, runtime, source] = await Promise.all([
      canonicalizeTargetPath(options.targetRoot), canonicalizeTargetPath(runtimeRoot), canonicalizeTargetPath(sourcePath),
    ]);
    const overlaps = (a: string, b: string) => a === b || below(a, b) || below(b, a);
    insist(!overlaps(target, runtime) && !overlaps(source, runtime) && !overlaps(target, source),
      'source, target and runtime output must be separate, non-overlapping directories');
    if (await statOrMissing(join(target, '.git'))) {
      const repo = await repository(target, options.stateDir, false);
      insist(!overlaps(runtime, repo.gitDir) && !(await registrations(repo.gitDir)).some(w =>
        overlaps(runtime, w.path) && !['native-worktrees', 'workspaces', 'integrator-verify'].some(name => below(join(options.stateDir, name), w.path))),
      'runtime output overlaps an operator checkout');
    }
  }

  private static async loaded(options: NativeGitRunOptions): Promise<NativeGitRun | undefined> {
    validateOptions(options);
    const state = resolve(options.stateDir);
    if (!await safeDirectory(state) || !await statOrMissing(join(state, locatorName))) return undefined;
    const loc = locatorSchema.parse(JSON.parse(await regular(join(state, locatorName))));
    insist(loc.state === state && loc.target === resolve(options.targetRoot) && loc.project === options.projectName &&
      loc.authorName === options.authorName && loc.authorEmail === options.authorEmail, 'run locator/configuration mismatch');
    const repo = await repository(loc.target, state, false);
    insist(repo.gitDir === loc.gitDir && repo.format === loc.format && repo.gitIdentity === loc.gitIdentity &&
      repo.targetIdentity === loc.targetIdentity, 'target repository was moved or replaced');
    return new NativeGitRun(loc);
  }

  static async inspect(options: NativeGitRunOptions): Promise<NativeGitRun | undefined> {
    const run = await this.loaded(options);
    if (run) {
      if (await statOrMissing(run.readyFile)) insist(await regular(run.readyFile) === run.runId, 'initialization marker is foreign');
      await run.state();
    }
    return run;
  }

  static async open(options: NativeGitRunOptions, resume: boolean): Promise<NativeGitRun> {
    const existing = await this.loaded(options);
    if (resume) {
      insist(existing, 'cannot resume without an immutable native Git run locator');
      await existing.bootstrap();
      await existing.finishPending();
      return existing;
    }
    insist(!existing, 'native Git run already exists; use resume or a new state directory');
    const state = resolve(options.stateDir), target = resolve(options.targetRoot);
    insist(!await statOrMissing(join(state, 'native-git-initialized')), 'missing locator for an initialized native run');
    const repo = await repository(target, state, options.autoInit);
    await safeDirectory(state, true);
    const loc: Locator = { version: 1, run: randomUUID(), target, state, gitDir: repo.gitDir,
      gitIdentity: repo.gitIdentity, targetIdentity: repo.targetIdentity, format: repo.format,
      project: options.projectName, authorName: options.authorName, authorEmail: options.authorEmail,
      createdAt: new Date().toISOString(), initial: '' };
    const gitArgs = [`--git-dir=${repo.admin}`, `--work-tree=${target}`];
    loc.initial = (await nativeGit([...gitArgs, 'rev-parse', '--verify', '--quiet', 'HEAD'], undefined, 1)).trimEnd();
    if (!loc.initial) {
      insist((await readdir(target)).every(s => s === '.git') &&
        (await nativeGit([...gitArgs, 'ls-files', '--cached', '-z'])) === '', 'unborn target contains uncommitted content');
      await nativeGit([...gitArgs, 'symbolic-ref', 'HEAD']);
      const empty = (await nativeGit([...gitArgs, 'mktree', '-z'], '')).trimEnd();
      loc.initial = (await nativeGit([...gitArgs, 'hash-object', '-t', 'commit', '-w', '--stdin'],
        commitImage(loc, { kind: 'root' }, empty, []))).trimEnd();
    }
    const run = new NativeGitRun(locatorSchema.parse(loc));
    await run.commit(loc.initial);
    await installOnce(join(state, locatorName), JSON.stringify(loc));
    await run.bootstrap();
    return run;
  }

  private async git(args: string[], input?: string): Promise<string> {
    insist(await directoryIdentity(this.gitDir) === this.loc.gitIdentity, 'pinned Git directory was replaced');
    return nativeGit([`--git-dir=${this.gitDir}`, '-c', `user.name=${this.loc.authorName}`, '-c', `user.email=${this.loc.authorEmail}`, ...args], input);
  }

  private id(value: string): string {
    insist(oid.safeParse(value).success && value.length === this.zero.length && value !== this.zero, 'invalid object ID');
    return value;
  }

  private async refs(): Promise<Map<string, string>> {
    const [out, worktrees] = await Promise.all([
      this.git(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)', this.ns, this.verifiedRef]),
      registrations(this.gitDir),
    ]);
    insist(!worktrees.some(w => w.branch === this.verifiedRef), `migration branch is checked out: ${this.verifiedRef}`);
    const refs = new Map<string, string>();
    for (const line of out.trimEnd().split('\n').filter(Boolean)) {
      const [ref, id, type, sym] = line.split('\0');
      insist(ref && id && type === 'commit' && sym === '' && (ref.startsWith(`${this.ns}/`) || ref === this.verifiedRef), 'foreign or symbolic run reference');
      refs.set(ref, this.id(id));
    }
    return refs;
  }

  private async transaction(commands: string[], guardCheckouts = false): Promise<void> {
    const write = async () => {
      await this.git(['update-ref', '--no-deref', '--stdin'],
        ['start', ...commands, 'prepare', 'commit', ''].join('\n'));
    };
    // prepare can lose a files-backend lock *before* the winner's refs are visible.
    // Drop all HEAD guards between attempts; retry the identical CAS, never remove a
    // lock or acknowledge it as evidence. Logical preimage failures go straight to
    // the caller, which can accept only its exact durable winner.
    for (let retry = 0; ; ++retry) {
      try {
        if (guardCheckouts) await withCheckoutGuards(this.gitDir, this.verifiedRef, write);
        else await write();
        return;
      } catch (error) {
        if (retry >= 6 || !(error instanceof Error) ||
            !/Unable to create '[^\n]+\.lock': File exists\./.test(error.message)) throw error;
        await delay(20 * 2 ** retry);
      }
    }
  }

  private async bootstrap(): Promise<void> {
    if (await statOrMissing(this.readyFile)) {
      insist(await regular(this.readyFile) === this.runId, 'initialization marker is foreign');
      await this.state();
      return;
    }
    const refs = await this.refs(), required = [this.verifiedRef, this.vRef, this.iRef, this.cursorRef];
    insist([...refs].every(([name, value]) => required.includes(name) && value === this.loc.initial),
      'unexpected references during native run initialization');
    if (required.some(name => !refs.has(name))) {
      await this.transaction(required.map(name => refs.has(name) ? `verify ${name} ${this.loc.initial}` : `create ${name} ${this.loc.initial}`),
        !refs.has(this.verifiedRef));
    }
    await installOnce(this.readyFile, this.runId).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'EEXIST') throw e; });
    insist(await regular(this.readyFile) === this.runId, 'foreign initialization marker');
  }

  private async commit(id: string): Promise<Commit> {
    this.id(id);
    const cached = this.objects.get(id);
    if (cached) return cached;
    const out = await this.git(['cat-file', '--batch'], `${id}\n`);
    const lf = out.indexOf('\n'), raw = out.slice(lf + 1, -1), sep = raw.indexOf('\n\n');
    insist(out.slice(0, lf).startsWith(`${id} commit `) && sep > 0, `not a Git commit: ${id}`);
    const headers = raw.slice(0, sep).split('\n');
    insist(headers[0]?.startsWith('tree '), 'commit missing Git tree');
    const object = { commit: id, tree: this.id(headers[0]!.slice(5)), parents: headers.filter(h => h.startsWith('parent ')).map(h => this.id(h.slice(7))),
      message: raw.slice(sep + 2), raw };
    this.objects.set(id, object);
    return object;
  }

  private typed(commit: Commit): Frame {
    const cached = this.decoded.get(commit.commit);
    if (cached) return cached;
    const start = commit.message.indexOf('\n\n');
    insist(start > 0, 'foreign or malformed native commit');
    const parsed = envelope.parse(JSON.parse(commit.message.slice(start + 2)));
    insist(parsed.run === this.runId, 'foreign native commit');
    // Validate the actual raw author, committer, timestamp, parent headers, tree, and canonical versioned body.
    const raw = commitImage(this.loc, parsed.data, commit.tree, commit.parents);
    insist(raw === commit.raw && createHash(this.loc.format).update(`commit ${Buffer.byteLength(raw)}\0`).update(raw).digest('hex') === commit.commit,
      'native commit metadata or object digest mismatch');
    this.decoded.set(commit.commit, parsed.data);
    return parsed.data;
  }

  private async tree(id: string): Promise<void> {
    insist((await this.git(['cat-file', '-t', this.id(id)])).trimEnd() === 'tree', `not a Git tree: ${id}`);
  }

  private async store(data: Frame, tree: string, parents: string[]): Promise<string> {
    frame.parse(data);
    await this.tree(tree);
    return this.id((await this.git(['hash-object', '-t', 'commit', '-w', '--stdin'], commitImage(this.loc, data, tree, parents))).trimEnd());
  }

  private async changed(a: string, b: string): Promise<string[]> {
    if (a === b) return [];
    const key = `${a}:${b}`, cached = this.diffs.get(key);
    if (cached) return cached;
    const out = await this.git(['diff-tree', '--no-commit-id', '-r', '-z', '--name-only', '--no-renames',
      '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', this.id(a), this.id(b), '--']);
    const paths = out.split('\0').filter(Boolean);
    this.diffs.set(key, paths);
    return paths;
  }

  private checkEntry(entry: Accepted, v: string): void {
    const fp = entry.gitFingerprint;
    insist(fp.headSha === v && (fp.headFile === this.verifiedRef || fp.headFile === `ref: ${this.verifiedRef}`) &&
      fp.indexSha256 == null && fp.refsSha256 == null && fp.indexEntriesV1 === undefined &&
      (!entry.targetPath || entry.targetPath === this.targetRoot || entry.targetPath === this.controlDir), 'journal fingerprint/run mismatch');
  }

  private async checkIntegration(entry: Accepted, head: EpochTip, candidate: string, live: ReadonlyMap<string, Accepted>): Promise<void> {
    this.checkEntry(entry, head.verifiedCommit);
    const intent = entry.provisional;
    insist(intent && !entry.epochSeal && !entry.publication?.required && intent.epochIndex === head.epoch && intent.planFingerprint === head.plan &&
      entry.baselineTree === head.tree && entry.candidateTree === candidate && intent.intendedTree === candidate, 'provisional epoch/tree preimage mismatch');
    const prefix = `phase-4-epoch-${head.epoch}-`;
    const refs = intent.executionRefs;
    insist(new Set(refs.map(r => r.executionId)).size === refs.length &&
      refs.every(r => r.ownerPhase === 4 && (!r.subflowKey || r.subflowKey === 'phase-4')) &&
      (!entry.completionRef || refs.some(r => isDeepStrictEqual(r, entry.completionRef))), 'invalid provisional execution references');
    if (intent.kind === 'task') {
      insist(entry.taskIds.length === 1 && entry.scopeId === `${prefix}task-${entry.taskIds[0]}` && !intent.repairId &&
        refs.every(r => r.executionId === `${r.flowId}/epoch-${head.epoch}-task-${entry.taskIds[0]}-integrate`) &&
        (!entry.executionScopePrefix || refs.some(r => r.executionId === entry.executionScopePrefix)) &&
        !live.has(entry.taskIds[0]!) && (!intent.stubContract || intent.stubContract.taskId === entry.taskIds[0]), 'provisional task membership mismatch');
    } else insist(intent.repairId && entry.scopeId === `${prefix}repair-${intent.repairId}` && !refs.length && !intent.stubContract,
      'provisional repair membership mismatch');
    const activeReceipts = new Set([...live.values()].map(r => r.scopeId));
    insist((intent.revalidatedReceiptIds ?? []).every(id => activeReceipts.has(id)) &&
      !(intent.historicalTaskIds ?? []).some(id => intent.deferredHistoricalTaskIds?.includes(id)) &&
      !(intent.wiringPaths ?? []).some(p => !entry.changedPaths.includes(p)) &&
      (intent.kind === 'task' || !intent.wiringPaths), 'inconsistent provisional validation evidence');
    insist(sameIds(entry.changedPaths, await this.changed(head.tree, candidate)), 'provisional changed paths mismatch');
  }

  private async chain(refs: Map<string, string>, v: GitPoint, cursor: string, i: string, closingRewind = false): Promise<Chain | undefined> {
    if (cursor === v.commit) {
      insist(i === cursor, 'closed epoch has a foreign integrated tip');
      return undefined;
    }
    const mark = await this.commit(cursor), marker = this.typed(mark);
    insist(marker.kind === 'epoch' && marker.verifiedCommit === v.commit && marker.taskGraph === refs.get(this.graphRef) && mark.tree === v.tree &&
      mark.parents.length === 1 && mark.parents[0] === v.commit && refs.get(this.epochRef(marker)) === i &&
      (closingRewind || !refs.has(this.rewindRef(marker.generation))), 'invalid or abandoned epoch marker or archive tip');
    const chain: Chain = { marker: cursor, tip: { ...fields({ ...mark, ...marker }), tree: mark.tree, commit: cursor },
      members: new Map([[cursor, mark.tree]]), live: new Map(), entries: [] };
    const backwards: Array<{ commit: Commit; entry: Accepted }> = [];
    for (let id = i; id !== cursor;) {
      const c = await this.commit(id), data = this.typed(c);
      insist(data.kind === 'integration' && sameEpoch(data, marker) && c.parents.length === 1 && data.base === c.parents[0],
        'foreign integrated commit or parent');
      backwards.push({ commit: c, entry: data.entry });
      id = data.base;
    }
    for (const item of backwards.reverse()) {
      await this.checkIntegration(item.entry, chain.tip, item.commit.tree, chain.live);
      if (item.entry.provisional!.kind === 'repair') chain.live.clear();
      else chain.live.set(item.entry.taskIds[0]!, item.entry);
      chain.entries.push({ commit: item.commit.commit, parent: chain.tip.commit, entry: item.entry });
      chain.tip.commit = item.commit.commit;
      chain.tip.tree = item.commit.tree;
      chain.members.set(chain.tip.commit, chain.tip.tree);
    }
    return chain;
  }

  private async checkPublication(data: Publication, refs: Map<string, string>, v: GitPoint, tree: string): Promise<void> {
    const entry = data.entry;
    this.checkEntry(entry, v.commit);
    insist(data.base === v.commit && entry.publication?.required && !entry.provisional && entry.candidateTree === tree,
      'verified publication request, parent, kind or candidate mismatch');
    const open = await this.chain(refs, v, data.cursor, data.integrated);
    const seal = entry.epochSeal;
    if (open || seal || entry.completionRef?.ownerPhase === 4 || entry.scopeId.startsWith('phase-4-')) {
      insist(open && seal && entry.scopeId === `phase-4-epoch-${open.tip.epoch}` && seal.epochIndex === open.tip.epoch &&
        seal.planFingerprint === open.tip.plan && seal.integratedTreeOid === open.tip.tree && entry.baselineTree === open.tip.tree &&
        seal.candidateTreeOid === tree && sameIds(entry.taskIds, seal.receipts.map(r => r.taskId)) &&
        (!entry.completionRef || (entry.completionRef.ownerPhase === 4 && entry.completionRef.executionId ===
          `${entry.completionRef.flowId}/epoch-${open.tip.epoch}-commit`)), 'epoch seal does not match integrated history');
      const regressionCovered = seal.workspaceRegression?.treeOid === tree
        ? new Set(seal.workspaceRegression.taskIds)
        : undefined;
      for (const proof of seal.receipts) {
        insist(open.live.get(proof.taskId)?.scopeId === proof.receiptId &&
          (tree === open.tip.tree || seal.reverifiedTaskIds.includes(proof.taskId) || Boolean(regressionCovered?.has(proof.taskId))),
        'unproven task in epoch seal');
      }
      insist(open.entries.every(({ entry: r }) => r.provisional!.kind !== 'task' || entry.taskIds.includes(r.taskIds[0]!) || r.baselineTree === r.candidateTree) &&
        (!seal.workspaceRegression || seal.workspaceRegression.treeOid === tree), 'incomplete or foreign seal evidence');
    } else insist(entry.baselineTree === v.tree, 'verified transaction baseline does not match its parent');
    insist(sameIds(entry.changedPaths, await this.changed(v.tree, tree)), 'verified changed paths mismatch');
  }

  private async publicObject(sha: string, refs: Map<string, string>): Promise<Publication> {
    const c = await this.commit(sha), data = this.typed(c);
    insist(data.kind === 'verified' && c.parents.length === 1 && c.parents[0] === data.base &&
      refs.get(this.publicationRef(data.base)) === sha, 'public commit has no matching immutable publication authorization');
    const checked = this.checkedPublic.get(sha);
    if (checked) {
      insist(!checked.epochRef || (refs.get(checked.epochRef) === data.integrated && !refs.has(checked.rewindRef!)), 'verified private archive moved');
    } else {
      await this.checkPublication(data, refs, await this.commit(data.base), c.tree);
      const marker = data.cursor !== data.base ? this.typed(await this.commit(data.cursor)) : undefined;
      this.checkedPublic.set(sha, marker?.kind === 'epoch' ? { epochRef: this.epochRef(marker), rewindRef: this.rewindRef(marker.generation) } : {});
    }
    return data;
  }

  private async state(): Promise<State> {
    let refs = await this.refs();
    // Files-backed for-each-ref is not a snapshot reader. Retry only when the observed
    // reference set actually changed during validation, never bless a persistently invalid tuple.
    for (let attempt = 0; ; ++attempt) {
      try { return await this.readState(refs); } catch (error) {
        if (attempt === 2) throw error;
        const now = await this.refs();
        if (isDeepStrictEqual(now, refs)) throw error;
        refs = now;
      }
    }
  }

  private async readState(refs: Map<string, string>): Promise<State> {
    const sha = refs.get(this.verifiedRef), mirror = refs.get(this.vRef), i = refs.get(this.iRef), cursor = refs.get(this.cursorRef);
    insist(sha && mirror && i && cursor, 'missing native run references');
    const v = await this.commit(sha);
    const history: Accepted[] = [];
    for (let id = sha; id !== this.loc.initial;) {
      const p = await this.publicObject(id, refs);
      history.push(p.entry);
      id = p.base;
    }
    const first = refs.get(this.firstEpochRef), graph = refs.get(this.graphRef);
    if (graph) await this.graphDigest(graph);
    if (first) {
      const start = await this.commit(first), marker = this.typed(start);
      insist(marker.kind === 'epoch' && start.parents.length === 1 && start.parents[0] === marker.verifiedCommit &&
        start.tree === (await this.commit(marker.verifiedCommit)).tree && refs.has(this.epochRef(marker)) &&
        marker.taskGraph === graph, 'first epoch has a missing or incompatible task graph binding');
    } else insist(!history.some(e => e.epochSeal) && ![...refs.keys()].some(name =>
      ['epochs/', 'rewinds/', 'tasks/'].some(prefix => name.startsWith(`${this.ns}/${prefix}`))), 'missing first epoch fence');
    await this.tree(v.tree);
    const state: State = { refs, v, mirror, i, cursor, history: history.reverse() };
    if (mirror !== sha) {
      const data = await this.publicObject(sha, refs);
      insist(data.base === mirror && (i === data.integrated || i === sha) && (cursor === data.cursor || cursor === sha),
        'foreign movement of public or integrated references');
      state.pending = { sha, data };
    } else {
      if (cursor !== sha || i !== sha) {
        const tip = this.typed(await this.commit(cursor === sha ? i : cursor));
        insist(tip.kind === 'epoch' || tip.kind === 'integration', 'foreign integrated cursor');
        const undo = refs.get(this.rewindRef(tip.generation));
        if (undo) {
          const c = await this.commit(undo), data = this.typed(c);
          insist(data.kind === 'rewind' && sameEpoch(data, tip) && data.verifiedCommit === sha && c.tree === v.tree &&
            c.parents.length === 1 && c.parents[0] === data.base && (i === data.base || i === sha) && (cursor === data.marker || cursor === sha) &&
            !refs.has(this.publicationRef(sha)), 'foreign rewind intent or preimage');
          await this.chain(refs, v, data.marker, data.base, true);
          state.rewind = { sha: undo, data };
        }
      }
      if (!state.rewind) state.chain = await this.chain(refs, v, cursor, i);
      const pending = refs.get(this.publicationRef(sha));
      if (pending) {
        const data = await this.publicObject(pending, refs);
        insist(data.base === sha && data.integrated === i && data.cursor === cursor, 'unrelated publication intent');
        state.pending = { sha: pending, data };
      }
      // I and cursor cannot both be silently reset to V (or to a different generation) while
      // a live archive is still anchored to V. Closed generations have a rewind or verified receipt.
      for (const [name, id] of refs) {
        if (!name.startsWith(`${this.ns}/epochs/`)) continue;
        const head = this.typed(await this.commit(id));
        insist((head.kind === 'integration' || head.kind === 'epoch') && this.epochRef(head) === name, 'foreign epoch archive');
        if (head.verifiedCommit === sha && !refs.has(this.rewindRef(head.generation))) {
          insist(state.chain?.tip.generation === head.generation && i === id, 'open archive has no matching integrated cursor');
        }
      }
    }
    return state;
  }

  private async finishPending(only?: string): Promise<void> {
    // First publish the authorized commit. Move the private cursors only afterwards, then the
    // verified guard last. Every intermediate state identifies its unique parent/I/cursor tuple.
    for (;;) {
      const s = await this.state(), p = s.pending;
      if ((!s.rewind && !p) || (only && s.rewind?.sha !== only && p?.sha !== only)) return;
      try {
        if (s.rewind) {
          await this.transaction([`verify ${this.rewindRef(s.rewind.data.generation)} ${s.rewind.sha}`, `verify ${this.verifiedRef} ${s.v.commit}`,
            `verify ${this.vRef} ${s.mirror}`, `update ${this.iRef} ${s.v.commit} ${s.i}`, `update ${this.cursorRef} ${s.v.commit} ${s.cursor}`]);
        } else if (p) {
          const checks = [`verify ${this.publicationRef(p.data.base)} ${p.sha}`];
          if (p.data.cursor !== p.data.base) {
            const marker = this.typed(await this.commit(p.data.cursor));
            insist(marker.kind === 'epoch', 'invalid closing generation');
            checks.push(`verify ${this.epochRef(marker)} ${p.data.integrated}`, `verify ${this.rewindRef(marker.generation)} ${this.zero}`);
          }
          if (s.v.commit !== p.sha) {
            await this.transaction([...checks,
              `verify ${this.iRef} ${s.i}`, `verify ${this.cursorRef} ${s.cursor}`,
              `verify ${this.vRef} ${s.mirror}`, `update ${this.verifiedRef} ${p.sha} ${p.data.base}`], true);
          } else if (s.i !== p.sha || s.cursor !== p.sha) {
            await this.transaction([...checks, `verify ${this.verifiedRef} ${p.sha}`, `verify ${this.vRef} ${s.mirror}`,
              `update ${this.iRef} ${p.sha} ${s.i}`, `update ${this.cursorRef} ${p.sha} ${s.cursor}`]);
          } else {
            await this.transaction([...checks, `verify ${this.verifiedRef} ${p.sha}`, `verify ${this.iRef} ${p.sha}`,
              `verify ${this.cursorRef} ${p.sha}`, `update ${this.vRef} ${p.sha} ${s.mirror}`]);
          }
        }
      } catch (error) {
        const now = await this.state();
        if (s.i === now.i && s.cursor === now.cursor && s.mirror === now.mirror && s.v.commit === now.v.commit) throw error;
      }
    }
  }

  async verified(): Promise<GitPoint> {
    const { commit, tree } = (await this.state()).v;
    return { commit, tree };
  }

  private unsealed(s: State): string[] {
    insist(!s.pending && !s.rewind, 'a publication or rewind is pending; reconcile it before mutating this epoch');
    return [`verify ${this.publicationRef(s.v.commit)} ${this.zero}`, `verify ${this.verifiedRef} ${s.v.commit}`, `verify ${this.vRef} ${s.v.commit}`];
  }

  private async graphDigest(id: string): Promise<string> {
    const c = await this.commit(id), data = this.typed(c);
    insist(data.kind === 'task-graph' && c.parents.length === 1 && c.parents[0] === this.loc.initial &&
      c.tree === (await this.commit(this.loc.initial)).tree, 'foreign task graph authorization');
    return data.digest;
  }

  async assertTaskGraph(digest: string): Promise<void> {
    const graph = (await this.state()).refs.get(this.graphRef);
    insist(graph && await this.graphDigest(graph) === digest, 'semantic task graph differs from its immutable binding');
  }

  /** Phase 4 binds the semantic descriptor before scheduling. The first-epoch fence never moves,
   * even when a rapid open + rewind would otherwise leave the V/I preimages indistinguishable. */
  async bindTaskGraph(digest: string): Promise<void> {
    sha256.parse(digest);
    const s = await this.state(), existing = s.refs.get(this.graphRef);
    if (existing) {
      insist(await this.graphDigest(existing) === digest, 'semantic task graph digest differs from its immutable binding');
      return;
    }
    insist(!s.refs.has(this.firstEpochRef), 'cannot backfill a missing task graph binding after the first epoch');
    const commit = await this.store({ kind: 'task-graph', digest }, (await this.commit(this.loc.initial)).tree, [this.loc.initial]);
    try {
      await this.transaction([`create ${this.graphRef} ${commit}`, `verify ${this.firstEpochRef} ${this.zero}`]);
    } catch (error) {
      const winner = (await this.state()).refs.get(this.graphRef);
      if (!winner) throw error;
      insist(winner === commit && await this.graphDigest(winner) === digest, 'a different semantic task graph binding won the race');
    }
  }

  async beginEpoch(epoch: number, plan: string): Promise<EpochTip> {
    index.parse(epoch); text.parse(plan);
    const s = await this.state(), checks = this.unsealed(s);
    if (s.chain) {
      insist(s.chain.tip.epoch === epoch && s.chain.tip.plan === plan, 'another epoch or plan is already open');
      return s.chain.tip;
    }
    insist(!s.history.some(e => e.epochSeal && e.epochSeal.epochIndex >= epoch), 'cannot reopen a verified epoch');
    const graph = s.refs.get(this.graphRef), first = s.refs.get(this.firstEpochRef);
    const data = { kind: 'epoch' as const, epoch, plan, generation: randomUUID(), verifiedCommit: s.v.commit, ...(graph ? { taskGraph: graph } : {}) };
    const commit = await this.store(data, s.v.tree, [s.v.commit]);
    try {
      await this.transaction([...checks, `verify ${this.graphRef} ${graph ?? this.zero}`,
        first ? `verify ${this.firstEpochRef} ${first}` : `create ${this.firstEpochRef} ${commit}`,
        `update ${this.iRef} ${commit} ${s.i}`, `update ${this.cursorRef} ${commit} ${s.cursor}`,
        `create ${this.epochRef(data)} ${commit}`]);
    } catch (error) {
      const now = await this.state(), winner = now.chain?.tip;
      if (winner?.epoch === epoch && winner.plan === plan && winner.verifiedCommit === s.v.commit) return winner;
      if (!first && !graph && !now.refs.has(this.firstEpochRef) && now.refs.has(this.graphRef) && now.v.commit === s.v.commit) {
        return this.beginEpoch(epoch, plan);
      }
      throw error;
    }
    return { epoch, plan, generation: data.generation, verifiedCommit: s.v.commit, commit, tree: s.v.tree };
  }

  async currentEpoch(): Promise<EpochTip | undefined> {
    const s = await this.state();
    // Discovery stays strictly read-only. A public commit already installed logically closes its epoch.
    return s.pending ? undefined : s.chain?.tip;
  }

  private member(s: State, expected: EpochTip, tipOnly: boolean): Chain {
    const chain = s.chain;
    insist(!s.pending && chain && isDeepStrictEqual(fields(chain.tip), fields(expected)) &&
      chain.members.get(expected.commit) === expected.tree && (!tipOnly || chain.tip.commit === expected.commit), 'stale epoch, generation or integrated commit');
    return chain;
  }

  private candidateRef(base: EpochTip, taskId: string, contextHash: string): string {
    text.parse(taskId); text.parse(contextHash);
    return `${this.ns}/tasks/${base.generation}/${digest(taskId)}/${digest(contextHash)}/${base.commit}`;
  }

  private async candidate(sha: string, base: EpochTip, taskId: string, contextHash: string): Promise<SavedTask> {
    const c = await this.commit(sha), data = this.typed(c);
    insist(data.kind === 'candidate' && sameEpoch(data, base) && data.taskId === taskId && data.contextHash === contextHash &&
      data.baseCommit === base.commit && data.baseTree === base.tree && c.parents.length === 1 && c.parents[0] === base.commit, 'invalid saved task evidence');
    await this.tree(c.tree);
    return { baseCommit: base.commit, baseTree: base.tree, tree: c.tree,
      ...(data.ownershipBlocker ? { ownershipBlocker: structuredClone(data.ownershipBlocker) } : {}) };
  }

  async saveTask(base: EpochTip, taskId: string, tree: string, contextHash: string, ownershipBlocker?: OwnershipBlocker): Promise<void> {
    const s = await this.state();
    this.member(s, base, false);
    const ref = this.candidateRef(base, taskId, contextHash);
    const commit = await this.store({ kind: 'candidate', ...fields(base), baseCommit: base.commit, baseTree: base.tree,
      taskId, contextHash, ...(ownershipBlocker ? { ownershipBlocker } : {}) }, tree, [base.commit]);
    const saved = s.refs.get(ref);
    insist(!saved || saved === commit, 'conflicting completed candidate for the same base and context');
    try {
      await this.transaction([...this.unsealed(s), `verify ${this.rewindRef(base.generation)} ${this.zero}`, `verify ${this.cursorRef} ${s.cursor}`,
        saved ? `verify ${ref} ${commit}` : `create ${ref} ${commit}`]);
    } catch (error) {
      const now = await this.state();
      this.member(now, base, false);
      if (now.refs.get(ref) !== commit) throw error;
    }
  }

  async savedTask(current: EpochTip, taskId: string, contextHash: string): Promise<SavedTask | undefined> {
    const s = await this.state(), chain = this.member(s, current, false);
    const candidates = [...chain.members];
    for (let n = candidates.findIndex(([id]) => id === current.commit); n >= 0; --n) {
      const [commit, tree] = candidates[n]!, base = { ...current, commit, tree };
      const sha = s.refs.get(this.candidateRef(base, taskId, contextHash));
      if (sha) return this.candidate(sha, base, taskId, contextHash);
    }
    return undefined;
  }

  async integrate(expected: EpochTip, entry: TransactionJournalEntry): Promise<GitPoint> {
    const receipt = receiptImage(entry), s = await this.state();
    const chain = this.member(s, expected, true);
    await this.checkIntegration(receipt, expected, receipt.candidateTree, chain.live);
    const commit = await this.store({ kind: 'integration', ...fields(expected), base: expected.commit, entry: receipt },
      receipt.candidateTree, [expected.commit]);
    await this.transaction([...this.unsealed(s), `verify ${this.rewindRef(expected.generation)} ${this.zero}`, `verify ${this.cursorRef} ${s.cursor}`,
      `update ${this.iRef} ${commit} ${expected.commit}`, `update ${this.epochRef(expected)} ${commit} ${expected.commit}`]);
    return { commit, tree: receipt.candidateTree };
  }

  async integrations(head: EpochTip): Promise<Array<{ commit: string; parent: string; entry: TransactionJournalEntry }>> {
    return structuredClone(this.member(await this.state(), head, true).entries);
  }

  async rewind(expected: EpochTip, operationId: string): Promise<void> {
    text.parse(operationId);
    const s = await this.state(), ref = this.rewindRef(expected.generation), done = s.refs.get(ref);
    if (done) {
      const c = await this.commit(done), data = this.typed(c);
      insist(data.kind === 'rewind' && sameEpoch(data, expected) && data.operationId === operationId &&
        data.base === expected.commit && c.parents.length === 1 && c.parents[0] === expected.commit &&
        (await this.commit(expected.commit)).tree === expected.tree && c.tree === (await this.commit(expected.verifiedCommit)).tree &&
        s.refs.get(this.epochRef(expected)) === expected.commit,
      'rewind operation belongs to a different preimage');
      if (s.rewind?.sha === done) await this.finishPending(done);
      return;
    }
    const chain = this.member(s, expected, true);
    for (const [name, id] of s.refs) {
      if (name.startsWith(`${this.ns}/rewinds/`)) {
        const prior = this.typed(await this.commit(id));
        insist(prior.kind === 'rewind' && prior.operationId !== operationId, 'rewind operationId was already used');
      }
    }
    const commit = await this.store({ kind: 'rewind', ...fields(expected), operationId, base: expected.commit, marker: chain.marker }, s.v.tree, [expected.commit]);
    try {
      await this.transaction([...this.unsealed(s), `verify ${this.epochRef(expected)} ${s.i}`, `create ${ref} ${commit}`,
        `verify ${this.iRef} ${s.i}`, `verify ${this.cursorRef} ${s.cursor}`]);
    } catch (error) { if ((await this.state()).refs.get(ref) !== commit) throw error; }
    await this.finishPending(commit);
  }

  /** Call after durable acceptance, before Cadre completion/accounting or journal release. On restart
   * open(resume) finishes the authorized Git handoff; callers replay the receipt, then run callbacks. */
  async publishVerified(entry: TransactionJournalEntry): Promise<string> {
    const receipt = receiptImage(entry), s = await this.state();
    insist(!s.rewind, 'cannot publish an abandoned generation');
    if (s.pending) {
      insist(isDeepStrictEqual(s.pending.data.entry, receipt), 'another verified publication is pending');
      await this.finishPending(s.pending.sha);
      return s.pending.sha;
    }
    if (s.v.commit !== this.loc.initial && receipt.gitFingerprint.headSha !== s.v.commit) {
      const published = await this.publicObject(s.v.commit, s.refs);
      insist(isDeepStrictEqual(published.entry, receipt), 'foreign, stale or incompatible verified publication');
      return s.v.commit;
    }
    insist(!s.history.some(prior => prior.scopeId === receipt.scopeId), 'verified scope was already committed');
    const data: Publication = { kind: 'verified', base: s.v.commit, integrated: s.i, cursor: s.cursor, entry: receipt };
    await this.checkPublication(data, s.refs, s.v, receipt.candidateTree);
    const sha = await this.store(data, receipt.candidateTree, [s.v.commit]);
    try {
      await this.transaction([`create ${this.publicationRef(s.v.commit)} ${sha}`, `verify ${this.verifiedRef} ${s.v.commit}`,
        ...(s.chain ? [`verify ${this.rewindRef(s.chain.tip.generation)} ${this.zero}`, `verify ${this.epochRef(s.chain.tip)} ${s.i}`] : []),
        `verify ${this.vRef} ${s.mirror}`, `verify ${this.iRef} ${s.i}`, `verify ${this.cursorRef} ${s.cursor}`]);
    } catch (error) { if ((await this.state()).refs.get(this.publicationRef(s.v.commit)) !== sha) throw error; }
    await this.finishPending(sha);
    return sha;
  }

  async verifiedReceipt(): Promise<TransactionJournalEntry | undefined> {
    return structuredClone((await this.state()).history.at(-1));
  }

  async verifiedHistory(): Promise<TransactionJournalEntry[]> { return structuredClone((await this.state()).history); }

  async attachWorktree(dir: string, tree: string, commit?: string): Promise<void> {
    await this.tree(tree);
    if (commit) insist((await this.commit(commit)).tree === tree, 'worktree commit does not contain its requested tree');
    else commit = await this.store({ kind: 'snapshot' }, tree, []);
    await this.worktrees.attach(dir, commit);
  }

  /** Authenticate the checkout and return its actual detached HEAD tree, not a cached materialization. */
  async assertWorktree(dir: string): Promise<string> {
    insist(await directoryIdentity(this.gitDir) === this.loc.gitIdentity, 'pinned Git directory was replaced');
    return (await this.commit(await this.worktrees.assert(dir))).tree;
  }
  async removeWorktree(dir: string): Promise<void> {
    insist(await directoryIdentity(this.gitDir) === this.loc.gitIdentity, 'pinned Git directory was replaced');
    await this.worktrees.remove(dir);
  }
  /** Startup only, under the exclusive runtime lock and before launching any workers. */
  async cleanupStaleWorktrees(): Promise<void> {
    insist(await directoryIdentity(this.gitDir) === this.loc.gitIdentity, 'pinned Git directory was replaced');
    await this.worktrees.cleanup(this.controlDir);
  }
}

/** Grant checks can authenticate a worktree without opening (or recovering) a writable migration run. */
export async function verifyNativeWorktreeOwnership(stateDir: string, gitDir: string, dir: string, expectedOperatorRoot?: string): Promise<void> {
  const state = resolve(stateDir);
  insist(await safeDirectory(state), 'missing run state');
  const loc = locatorSchema.parse(JSON.parse(await regular(join(state, locatorName))));
  insist(loc.state === state && loc.gitDir === gitDir && await directoryIdentity(gitDir) === loc.gitIdentity, 'foreign worktree repository');
  if (expectedOperatorRoot !== undefined) insist(resolve(expectedOperatorRoot) === loc.target && await directoryIdentity(loc.target) === loc.targetIdentity,
    'foreign operator checkout');
  await new NativeWorktrees(state, gitDir, loc.run).assert(dir);
}
