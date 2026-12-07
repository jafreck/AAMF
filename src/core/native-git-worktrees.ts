import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
const config = [
  '--no-pager', '--no-replace-objects', '-c', `core.hooksPath=${nullDevice}`,
  '-c', 'core.fsmonitor=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
  '-c', 'submodule.recurse=false', '-c', 'protocol.allow=never', '-c', 'commit.gpgSign=false',
  '-c', 'core.fsync=loose-object,reference', '-c', 'core.fsyncMethod=fsync',
  '-c', 'core.filesRefLockTimeout=100',
  '-c', 'worktree.useRelativePaths=false', '-c', 'core.logAllRefUpdates=false',
];

/** Plumbing never inherits the invoking checkout, alternate index, trace commands, or a user's Git config. */
function gitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullDevice, GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0', GIT_GRAFT_FILE: nullDevice,
  };
}

export async function nativeGit(args: string[], input?: string, allowExit?: number): Promise<string> {
  return new Promise((done, reject) => {
    const child = execFile('git', [...config, ...args], {
      maxBuffer: 64 * 1024 * 1024, env: gitEnv(),
    }, (error, stdout, stderr) => {
      if (error && (allowExit === undefined || error.code !== allowExit)) {
        reject(new Error(`Native Git ${args.find(a => !a.startsWith('-'))} failed: ${stderr.trim() || error.message}`));
      } else if (stderr.includes('broken ref') || stderr.includes('ignoring dangling')) {
        reject(new Error(`Invalid native Git reference: ${stderr.trim()}`));
      } else done(stdout);
    });
    child.stdin!.on('error', (err: NodeJS.ErrnoException) => { if (err.code !== 'EPIPE') reject(err); });
    child.stdin!.end(input);
  });
}

export function insist(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(`Native Git: ${detail}`);
}

export async function statOrMissing(path: string) {
  return lstat(path, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });
}

export async function regular(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    insist((await file.stat()).isFile(), `not a regular file: ${path}`);
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

/** Fully written before visibility, and never replaces an existing locator/ownership claim. */
export async function installOnce(path: string, value: string): Promise<void> {
  const staging = join(dirname(path), `.native-${randomUUID()}.pending`);
  const file = await open(staging, 'wx', 0o600);
  try {
    try { await file.writeFile(value); await file.sync(); } finally { await file.close(); }
    await link(staging, path);
    const dir = await open(dirname(path), 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  } finally { await unlink(staging); }
}

export function below(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function gitLine(value: string): string {
  const line = value.replace(/\r?\n$/, '');
  insist(!/[\r\n\0]/.test(line), 'malformed Git administrative line');
  return line;
}

export function pointsTo(from: string, value: string, to: string): boolean {
  // Resolving untrusted strings lexically would collapse symlink/../ or silently accept trailing
  // whitespace. Require the exact absolute or relative spelling Git uses for this known link.
  return value === to || value === relative(from, to);
}

export async function safeDirectory(path: string, create = false): Promise<boolean> {
  const parent = dirname(path);
  if (parent !== path && !await safeDirectory(parent, create)) return false;
  let st = await statOrMissing(path);
  if (!st && create) {
    await mkdir(path, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'EEXIST') throw e; });
    st = await statOrMissing(path);
  }
  if (!st) return false;
  insist(st.isDirectory(), `expected a directory, not a symlink or file: ${path}`);
  return true;
}

export interface Registration { path: string; branch?: string; detached: boolean; locked?: string; head?: string }

export async function registrations(gitDir: string): Promise<Registration[]> {
  const out = await nativeGit([`--git-dir=${gitDir}`, 'worktree', 'list', '--porcelain', '-z']);
  return out.split('\0\0').filter(Boolean).map(block => {
    const fields = block.split('\0');
    const field = (name: string) => fields.find(f => f.startsWith(`${name} `))?.slice(name.length + 1);
    const path = field('worktree');
    insist(path && isAbsolute(path), 'malformed registered worktree');
    return { path, branch: field('branch'), detached: fields.includes('detached'), locked: field('locked'), head: field('HEAD') };
  });
}

function headGuard(w: Registration): string {
  insist(w.branch?.startsWith('refs/heads/') || w.detached && w.head && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(w.head), 'malformed registered HEAD');
  return w.branch ? `symref-verify HEAD ${JSON.stringify(w.branch)}` : `verify HEAD ${w.head}`;
}

/** Git disallows updates to worktrees/<id>/HEAD through the common refstore. Prepare a verify-only
 * transaction in that worktree's own refstore. Closing stdin (including runtime death) aborts it. */
async function holdHead(admin: string, guard: string): Promise<() => Promise<void>> {
  const child = spawn('git', [...config, `--git-dir=${admin}`, 'update-ref', '--no-deref', '--stdin'], { env: gitEnv(), stdio: 'pipe' });
  let detail = '';
  child.stderr.setEncoding('utf8').on('data', (s: string) => { detail = (detail + s).slice(-4096); });
  child.stdin.on('error', () => { /* An exited Git process reports its error on close. */ });
  const done = new Promise<string | undefined>(finish => {
    child.once('error', err => finish(err.message));
    child.once('close', code => finish(code === 0 ? undefined : detail.trim() || `exit ${code}`));
  });
  const ready = new Promise<void>((ack, reject) => {
    let response = '';
    child.stdout.setEncoding('utf8').on('data', (s: string) => {
      response = (response + s).slice(-256);
      if (response.includes('prepare: ok\n')) ack();
    });
    void done.then(error => reject(new Error(`Native Git: unable to guard registered HEAD: ${error ?? 'aborted'}`)));
  });
  child.stdin.write(`start\n${guard}\nprepare\n`);
  try { await ready; } catch (error) { child.stdin.end(); await done; throw error; }
  return async () => {
    child.stdin.end('abort\n');
    const error = await done;
    insist(!error, `failed to release checkout HEAD guard: ${error}`);
  };
}

/** Hold all existing checkout HEADs, then re-read their symbolic/detached state while locked:
 * an OID-only Git verify can also match a newly attached branch at the same SHA. Git has no global
 * registry lock for a *new* operator worktree: operators must not concurrently create one on V. */
export async function withCheckoutGuards(common: string, branch: string, publish: () => Promise<void>): Promise<void> {
  const listed = await registrations(common);
  const primary = listed[0];
  insist(primary && !listed.some(w => w.branch === branch), `migration branch is checked out: ${branch}`);
  const admins = new Map([[primary.path, common]]);
  const directories = join(common, 'worktrees');
  if (await statOrMissing(directories)) {
    insist(await safeDirectory(directories), 'invalid worktree administration directory');
    for (const id of await readdir(directories, { withFileTypes: true })) {
      if (!id.isDirectory()) continue;
      const admin = join(directories, id.name);
      const backlink = gitLine(await regular(join(admin, 'gitdir')));
      const path = dirname(resolve(admin, backlink));
      insist(!admins.has(path), 'duplicate administrative worktree backlink');
      admins.set(path, admin);
    }
  }
  const release: Array<() => Promise<void>> = [];
  try {
    for (const w of listed) {
      const admin = admins.get(w.path);
      insist(admin, 'missing registered worktree administration during publication');
      release.push(await holdHead(admin, headGuard(w)));
    }
    const now = await registrations(common);
    insist(now.length === listed.length && now.every((w, j) => w.path === listed[j]?.path && headGuard(w) === headGuard(listed[j]!)) &&
      !now.some(w => w.branch === branch), 'operator worktree registrations changed during publication');
    await publish();
  } finally { await Promise.all(release.map(abort => abort())); }
}

const claimSchema = z.strictObject({ version: z.literal(1), run: z.uuid(), dir: z.string(), token: z.uuid() });
const bindingSchema = z.strictObject({ admin: z.string(), adminIdentity: z.string(), dirIdentity: z.string() });
type Claim = z.infer<typeof claimSchema>;
type Binding = z.infer<typeof bindingSchema>;

// Runtime holds the inter-process run lock. Serialize this process's concurrent attach/remove
// calls across manager instances too, so a delayed cleanup cannot remove a new incarnation.
const mutations = new Map<string, Promise<void>>();
async function mutate(dir: string, operation: () => Promise<void>): Promise<void> {
  const pending = (mutations.get(dir) ?? Promise.resolve()).then(operation);
  const barrier = pending.catch(() => undefined);
  mutations.set(dir, barrier);
  try { await pending; } finally { if (mutations.get(dir) === barrier) mutations.delete(dir); }
}

export async function directoryIdentity(path: string): Promise<string> {
  const st = await lstat(path, { bigint: true });
  insist(st.isDirectory(), `not a real directory: ${path}`);
  return `${st.dev}:${st.ino}`;
}

/** The locator and the lock reason are outside the worker. Never use its .git file to select a repository. */
export class NativeWorktrees {
  private readonly owners: string;

  constructor(private readonly state: string, private readonly common: string, private readonly run: string) {
    this.owners = join(state, 'native-git-worktree-owners');
  }

  private async path(dir: string): Promise<string> {
    insist(isAbsolute(dir) && resolve(dir) === dir && !/[\0\r\n]/.test(dir) && !relative(this.state, dir).toLowerCase().split(sep).includes('.git') &&
      ['native-worktrees', 'workspaces', 'integrator-verify'].some(name => below(join(this.state, name), dir)),
    `not a private worktree path: ${dir}`);
    await safeDirectory(dir);
    return join(this.owners, digest(dir));
  }

  private async claim(dir: string, create: boolean): Promise<{ claim: Claim; claimPath: string; bindingPath: string }> {
    const key = await this.path(dir);
    const file = `${key}.json`;
    insist(await safeDirectory(this.owners, create), `unowned worktree ${dir}`);
    if (!await statOrMissing(file) && create) {
      const registered = await registrations(this.common);
      insist(!registered.some(r => r.path === dir || below(dir, r.path) || below(r.path, dir)) && !await statOrMissing(dir),
        `refusing to adopt an existing worktree or directory: ${dir}`);
      await installOnce(file, JSON.stringify({ version: 1, run: this.run, dir, token: randomUUID() })).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'EEXIST') throw e;
      });
    }
    const claim = claimSchema.parse(JSON.parse(await regular(file)));
    insist(claim.run === this.run && claim.dir === dir, `foreign ownership record: ${dir}`);
    return { claim, claimPath: file, bindingPath: `${key}.binding` };
  }

  private reason(claim: Claim): string { return `aamf:${this.run}:${claim.token}`; }

  private async binding(claim: Claim, listed: Registration[], bindingPath: string, operation: 'assert' | 'attach' | 'remove'): Promise<{ admin: string; head: string }> {
    const dir = claim.dir;
    const found = listed.filter(r => r.path === dir || r.locked === this.reason(claim));
    const wt = found[0];
    insist(found.length === 1 && wt?.path === dir && wt.locked === this.reason(claim) && wt.detached && !wt.branch && wt.head,
      `unregistered, moved, attached, or foreign worktree: ${dir}`);
    insist(!listed.some(r => r.path !== dir && (below(dir, r.path) || below(r.path, dir))), `worktree overlaps another registration: ${dir}`);
    const root = join(this.common, 'worktrees');
    insist(await safeDirectory(root), 'missing worktree administration directory');
    const pinned: Binding | undefined = await statOrMissing(bindingPath) ? bindingSchema.parse(JSON.parse(await regular(bindingPath))) : undefined;
    let admin = pinned?.admin;
    if (!admin) {
      insist(operation !== 'assert', `missing private worktree binding: ${dir}`);
      // Creation crashed or this is the initial add. Locate Git's chosen ID from the trusted registration,
      // never from the worker's forward pointer. The lock token was durably reserved before worktree add.
      for (const id of await readdir(root, { withFileTypes: true })) {
        if (!id.isDirectory()) continue;
        const path = join(root, id.name);
        const lock = join(path, 'locked');
        if (await statOrMissing(lock) && gitLine(await regular(lock)) === this.reason(claim)) {
          insist(!admin, 'duplicated worktree ownership token');
          admin = path;
        }
      }
    }
    insist(admin && dirname(admin) === root && await safeDirectory(admin) && gitLine(await regular(join(admin, 'locked'))) === this.reason(claim),
      `invalid worktree administration binding: ${dir}`);
    const adminIdentity = await directoryIdentity(admin);
    insist(!pinned || pinned.adminIdentity === adminIdentity, 'worktree administration directory was replaced');
    const back = gitLine(await regular(join(admin, 'gitdir')));
    const common = gitLine(await regular(join(admin, 'commondir')));
    insist(pointsTo(admin, back, join(dir, '.git')) && pointsTo(admin, common, this.common) &&
      gitLine(await regular(join(admin, 'HEAD'))) === wt.head, `worktree Git linkage mismatch: ${dir}`);
    const resolved = await nativeGit([`--git-dir=${admin}`, `--work-tree=${dir}`, 'rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir']);
    insist(resolved === `${admin}\n${this.common}\n`, `worktree resolves outside the pinned repository: ${dir}`);
    if (await statOrMissing(dir)) {
      const forward = gitLine(await regular(join(dir, '.git')));
      insist(forward.startsWith('gitdir: ') && pointsTo(dir, forward.slice(8), admin), `worktree forward pointer mismatch: ${dir}`);
      const dirIdentity = await directoryIdentity(dir);
      if (pinned) insist(pinned.dirIdentity === dirIdentity, 'worktree directory was replaced');
      else {
        const image = JSON.stringify({ admin, adminIdentity, dirIdentity });
        await installOnce(bindingPath, image).catch(async (e: NodeJS.ErrnoException) => {
          if (e.code !== 'EEXIST' || await regular(bindingPath) !== image) throw e;
        });
      }
    } else {
      // A crashed cleanup may have removed just the working directory. Only the authenticated
      // admin record remains; Git can remove it by exact registered path without pruning any others.
      insist(operation === 'remove', `missing private worktree directory: ${dir}`);
    }
    return { admin, head: wt.head };
  }

  async assert(dir: string): Promise<string> {
    const { claim, bindingPath } = await this.claim(dir, false);
    return (await this.binding(claim, await registrations(this.common), bindingPath, 'assert')).head;
  }

  async attach(dir: string, commit: string): Promise<void> { await mutate(dir, () => this.doAttach(dir, commit)); }

  private async doAttach(dir: string, commit: string): Promise<void> {
    const { claim, bindingPath } = await this.claim(dir, true);
    let listed = await registrations(this.common);
    if (!await statOrMissing(dir) && listed.some(r => r.path === dir || r.locked === this.reason(claim))) {
      await this.doRemove(dir, true);
      listed = await registrations(this.common);
    }
    if (!listed.some(r => r.path === dir || r.locked === this.reason(claim))) {
      insist(!await statOrMissing(dir) && !listed.some(r => below(dir, r.path) || below(r.path, dir)),
        `refusing to adopt an existing directory: ${dir}`);
      if (await statOrMissing(bindingPath)) await unlink(bindingPath); // interrupted after successful unregister
      await safeDirectory(dirname(dir), true);
      await nativeGit([`--git-dir=${this.common}`, 'worktree', 'add', '--detach', '--no-checkout', '--lock',
        '--reason', this.reason(claim), '--', dir, commit]);
      listed = await registrations(this.common);
    }
    const actual = await this.binding(claim, listed, bindingPath, 'attach');
    const privateIndex = await statOrMissing(join(actual.admin, 'index'));
    insist(!privateIndex || (privateIndex.isFile() && privateIndex.nlink === 1n), 'unsafe private Git index');
    const repo = [`--git-dir=${actual.admin}`, `--work-tree=${dir}`];
    if (actual.head !== commit) {
      // Move only this private, positively identified detached HEAD; never run checkout or touch its files.
      await nativeGit([...repo, 'update-ref', '--no-deref', 'HEAD', commit, actual.head]);
    }
    // No -u/checkout: seed only the linked admin's index. Dirty worker files are untouched; callers
    // subsequently install the exact raw blobs. No inherited GIT_INDEX_FILE or sparse projection.
    await nativeGit([...repo, '-c', 'core.sparseCheckout=false', '-c', 'index.sparse=false', '-c', 'core.splitIndex=false',
      'read-tree', '--reset', '-i', '--no-sparse-checkout', '--no-recurse-submodules', commit]);
  }

  async remove(dir: string): Promise<void> { await mutate(dir, () => this.doRemove(dir)); }

  private async doRemove(dir: string, keepClaim = false): Promise<void> {
    const key = await this.path(dir);
    const listed = await registrations(this.common);
    if (!await safeDirectory(this.owners) || !await statOrMissing(`${key}.json`)) {
      insist(!await statOrMissing(dir) && !listed.some(r => r.path === dir || below(dir, r.path)), `not an owned worktree: ${dir}`);
      return;
    }
    const { claim, claimPath, bindingPath } = await this.claim(dir, false);
    if (!listed.some(r => r.path === dir || r.locked === this.reason(claim))) {
      insist(!await statOrMissing(dir), `unregistered directory is not removable: ${dir}`);
    } else {
      await this.binding(claim, listed, bindingPath, 'remove');
      await nativeGit([`--git-dir=${this.common}`, 'worktree', 'remove', '--force', '--force', '--', dir]);
    }
    if (await statOrMissing(bindingPath)) await unlink(bindingPath);
    if (!keepClaim) await unlink(claimPath);
  }

  async cleanup(keep: string): Promise<void> {
    if (!await safeDirectory(this.owners)) return;
    const stale: string[] = [];
    for (const name of await readdir(this.owners)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const owner = claimSchema.parse(JSON.parse(await regular(join(this.owners, name))));
      insist(owner.run === this.run && name === `${digest(owner.dir)}.json`, 'foreign or misfiled worktree ownership claim');
      await this.path(owner.dir);
      if (owner.dir !== keep) stale.push(owner.dir);
    }
    // Never enumerate the registry as a deletion list: an unclaimed checkout is not ours, even under state/.
    for (const dir of stale) await this.remove(dir);
  }
}
