import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { MismatchError, SetupError } from './errors.ts';
import type { AuditSummary, ExecFn } from './types.ts';
import { asUtf8, defaultExec, fileExists } from './util.ts';

const IGNORED_DIRS = new Set(['.git', '.raa', '.aamf', '.cargo', 'node_modules', 'target']);

export const CONTAINED_UNSAFE_CRATE = 'pg-sys-io';
const QUARANTINED_CRATE_PATTERN = /^pg-(?:sys|ffi)(?:-[a-z0-9-]+)?$/;
const PROCESS_LAUNCHER_BINS = new Set([
  'pg_ctl',
  'initdb',
  'pg_upgrade',
  'pg_rewind',
  'pg_createsubscriber',
  'psql',
  'pgbench',
  'createdb',
  'dropdb',
  'createuser',
  'dropuser',
  'vacuumdb',
  'reindexdb',
  'clusterdb',
]);
const PROCESS_LAUNCHER_CRATES = new Set([
  'pg-ctl',
  'initdb',
  'pg-initdb',
  'pg-upgrade',
  'pg-rewind',
  'pg-createsubscriber',
  'psql',
  'pg-psql',
  'pgbench',
  'pg-bench',
  'pg-scripts',
]);

export function isQuarantinedCrate(name: string): boolean {
  return QUARANTINED_CRATE_PATTERN.test(normalizeCrateName(name));
}

export const ALLOWED_SYS_CRATES: ReadonlySet<string> = new Set([
  'windows-sys',
  'linux-raw-sys',
  'js-sys',
  'aws-lc-sys',
  'aws-lc-fips-sys',
  'zstd-sys',
  'core-foundation-sys',
  'security-framework-sys',
  'llvm-sys',
  'libgssapi-sys',
  'gssapi-sys',
  'krb5-sys',
  'pam-sys',
  'python3-sys',
  'libperl-sys',
  'perl-sys',
  'tcl-sys',
  'libtcl-sys',
  'snowball-sys',
  'libstemmer-sys',
]);

export const TRANSITIVE_PROHIBITED_CRATES: readonly string[] = Object.freeze([
  'arrow',
  'cxx',
  'datafusion',
  'datafusion-sql',
  'duckdb',
  'fjall',
  'glommio',
  'gluesql',
  'heed',
  'j4rs',
  'jni',
  'libduckdb-sys',
  'libpg-query-sys',
  'libpq-sys',
  'librocksdb-sys',
  'libsql',
  'libsqlite3-sys',
  'libz-sys',
  'limbo',
  'lmdb',
  'lsm-tree',
  'lz4-sys',
  'memmap',
  'memmap2',
  'native-tls',
  'openssl',
  'openssl-sys',
  'pg-embed',
  'pg-parse',
  'pg-query',
  'pg-query-sys',
  'pgrx',
  'pgwire',
  'polars',
  'postgres',
  'postgres-protocol',
  'postgres-types',
  'postgresql-commands',
  'postgresql-embedded',
  'pq-sys',
  'redb',
  'rocksdb',
  'rusqlite',
  'sea-query',
  'sled',
  'sqlparser',
  'sqlx',
  'sqlx-core',
  'sqlx-postgres',
  'tokio-postgres',
  'tokio-uring',
  'turso',
]);

interface CargoMetadataPackage {
  id: string;
  name: string;
  manifest_path: string;
  dependencies?: Array<{ name: string; path?: string | null }>;
  targets?: Array<{ name?: string; kind: string[]; src_path: string }>;
}

interface CargoMetadata {
  packages: CargoMetadataPackage[];
  workspace_members: string[];
}

function normalizeCrateName(name: string): string {
  return name.toLowerCase().replaceAll('_', '-');
}

function failPolicy(message: string, phaseId: string): never {
  throw new MismatchError(message, { caseId: 'workspace-safety-and-policy', phaseId });
}

export function maskRust(source: string): string {
  return source
    .replace(
      /\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?:b|c)?r(#*)"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"|'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|.)|[^'\\\n])'/g,
      match => match.replace(/[^\n]/g, ' '),
    );
}

function stripCfgTestBlocks(masked: string): string {
  const chars = masked.split('');
  const pattern = /#\[\s*cfg\s*\(\s*(?:test|all\s*\([^)]*\btest\b[^)]*\))\s*\)\s*\]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(masked)) !== null) {
    let cursor = match.index + match[0].length;
    while (cursor < masked.length && masked[cursor] !== '{' && masked[cursor] !== ';') cursor += 1;
    if (cursor >= masked.length) break;
    let end = cursor + 1;
    if (masked[cursor] === '{') {
      let depth = 0;
      end = cursor;
      while (end < masked.length) {
        if (masked[end] === '{') depth += 1;
        else if (masked[end] === '}' && --depth === 0) {
          end += 1;
          break;
        }
        end += 1;
      }
    }
    for (let i = match.index; i < end; i += 1) {
      if (chars[i] !== '\n') chars[i] = ' ';
    }
    pattern.lastIndex = end;
  }
  return chars.join('');
}

async function collectRustFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const queue = [''];
  while (queue.length > 0) {
    const rel = queue.pop() ?? '';
    const entries = await readdir(rel ? join(root, rel) : root, { withFileTypes: true });
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) queue.push(child);
      } else if (entry.isFile() && entry.name.endsWith('.rs')) {
        out.push(child);
      }
    }
  }
  return out.sort();
}

export async function auditCandidateWorkspace(
  target: string,
  exec: ExecFn = defaultExec,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AuditSummary> {
  const resolvedTarget = resolve(target);
  let targetStat;
  try {
    targetStat = await stat(resolvedTarget);
  } catch {
    throw new SetupError(`Cannot read target workspace for safety audit: ${resolvedTarget}`);
  }
  if (!targetStat.isDirectory()) {
    throw new SetupError(`Target workspace is not a directory: ${resolvedTarget}`);
  }
  if (!(await fileExists(join(resolvedTarget, 'Cargo.lock')))) {
    failPolicy('Target workspace is missing committed Cargo.lock', 'missing-lockfile');
  }

  const metaRes = exec(
    'cargo',
    ['metadata', '--format-version', '1', '--locked', '--manifest-path', join(resolvedTarget, 'Cargo.toml')],
    { cwd: resolvedTarget, env, timeoutMs: 120_000 },
  );
  if (metaRes.status !== 0) {
    failPolicy(`cargo metadata --locked failed (exit ${metaRes.status}): ${asUtf8(metaRes.stderr).trim()}`, 'invalid-manifest');
  }
  let metadata: CargoMetadata;
  try {
    metadata = JSON.parse(asUtf8(metaRes.stdout)) as CargoMetadata;
  } catch (error) {
    failPolicy(`Invalid cargo metadata JSON: ${error instanceof Error ? error.message : String(error)}`, 'invalid-manifest');
  }

  const memberIds = new Set(metadata.workspace_members ?? []);
  const prohibitedSet = new Set(TRANSITIVE_PROHIBITED_CRATES.map(normalizeCrateName));
  const crateRoots = new Set<string>();
  const launcherBinRoots = new Set<string>();
  const launcherCrateNames = new Set<string>(PROCESS_LAUNCHER_CRATES);
  const crateDirs: Array<{ dir: string; name: string }> = [];

  for (const pkg of metadata.packages ?? []) {
    const normalized = normalizeCrateName(pkg.name);
    const isMember = memberIds.has(pkg.id);
    if (!isMember) {
      if (prohibitedSet.has(normalized)) {
        failPolicy(`Dependency graph contains prohibited crate ${pkg.name}`, 'prohibited-lockfile-crate');
      }
      if (normalized.endsWith('-sys') && !ALLOWED_SYS_CRATES.has(normalized)) {
        failPolicy(`Dependency graph contains prohibited native -sys crate ${pkg.name}`, 'prohibited-sys-crate');
      }
      continue;
    }

    const pkgDir = resolve(dirname(pkg.manifest_path));
    const relDir = relative(resolvedTarget, pkgDir).replace(/\\/g, '/');
    crateDirs.push({ dir: relDir, name: normalized });
    if (isQuarantinedCrate(normalized)) {
      if (!relDir) {
        failPolicy(
          `Quarantined sys/ffi crate ${pkg.name} must be an isolated workspace member, not the root package`,
          'contained-unsafe-isolation',
        );
      }
      launcherCrateNames.add(normalized);
    }
    for (const dep of pkg.dependencies ?? []) {
      if (!dep.path) continue;
      const depAbs = resolve(pkgDir, dep.path);
      if (depAbs !== resolvedTarget && !depAbs.startsWith(`${resolvedTarget}/`)) {
        failPolicy(`Package ${pkg.name} references external path dependency ${dep.path}`, 'no-external-path-dep');
      }
    }
    let hasLauncherBin = false;
    let hasOtherTargets = false;
    for (const tgt of pkg.targets ?? []) {
      if (tgt.kind.includes('custom-build')) {
        failPolicy(`First-party package ${pkg.name} declares forbidden custom build script ${tgt.src_path}`, 'no-build-rs');
      }
      if (tgt.kind.some(k => k === 'lib' || k === 'bin' || k === 'proc-macro' || k === 'rlib' || k === 'cdylib')) {
        const relSrc = relative(resolvedTarget, resolve(tgt.src_path)).replace(/\\/g, '/');
        crateRoots.add(relSrc);
        if (tgt.kind.includes('bin') && tgt.name && PROCESS_LAUNCHER_BINS.has(tgt.name)) {
          launcherBinRoots.add(relSrc);
          hasLauncherBin = true;
        } else {
          hasOtherTargets = true;
        }
      }
    }
    if (hasLauncherBin && !hasOtherTargets) {
      launcherCrateNames.add(normalized);
    }
  }

  crateDirs.sort((a, b) => b.dir.length - a.dir.length);
  const rsFiles = await collectRustFiles(resolvedTarget);
  if (rsFiles.length === 0) failPolicy('Target workspace contains no Rust source files', 'missing-sources');

  let containedUnsafeFiles = 0;
  for (const rel of rsFiles) {
    if (/(?:^|\/)build\.rs$/.test(rel)) {
      failPolicy(`First-party build script ${rel} is forbidden in workspace`, 'no-build-rs');
    }
    const owner = crateDirs.find(e => e.dir === '' || rel.startsWith(`${e.dir}/`))?.name ?? null;
    const isQuarantined = owner !== null && isQuarantinedCrate(owner);
    const source = await readFile(join(resolvedTarget, rel), 'utf8');
    const masked = maskRust(source);

    if (isQuarantined) {
      if (crateRoots.has(rel) && !/#!\[\s*(?:deny|forbid)\s*\([^)]*\bunsafe_code\b[^)]*\)\s*\]/.test(masked)) {
        failPolicy(`Crate root ${rel} in quarantined crate ${owner} is missing #![deny(unsafe_code)]`, 'deny-unsafe');
      }
      if (/#!\[\s*(?:allow|warn|expect)\s*\([^)]*\bunsafe_code\b[^)]*\)\s*\]/.test(masked)) {
        failPolicy(`Source ${rel} in quarantined crate ${owner} relaxes unsafe_code at crate/module level`, 'no-crate-unsafe-allow');
      }
      if (/\bunsafe\b/.test(masked)) containedUnsafeFiles += 1;
    } else {
      if (crateRoots.has(rel) && !/#!\[\s*forbid\s*\([^)]*\bunsafe_code\b[^)]*\)\s*\]/.test(masked)) {
        failPolicy(`Crate root ${rel} is missing #![forbid(unsafe_code)]`, 'forbid-unsafe');
      }
      if (/#\s*!?\s*\[\s*(?:allow|warn|expect)\s*\([^)]*\bunsafe_code\b[^)]*\)\s*\]/.test(masked)) {
        failPolicy(`First-party source ${rel} relaxes unsafe_code lint outside quarantined pg-sys*/pg-ffi* crates`, 'no-unsafe-allow');
      }
      if (/\bunsafe\b/.test(masked)) {
        failPolicy(`First-party source ${rel} contains forbidden unsafe code outside quarantined pg-sys*/pg-ffi* crates`, 'no-unsafe');
      }
      if (/\bextern\s*\{/.test(masked)) {
        failPolicy(`First-party source ${rel} contains forbidden extern FFI block outside quarantined pg-sys*/pg-ffi* crates`, 'no-ffi');
      }
      if (/\bextern\s+fn\b/.test(masked)) {
        failPolicy(`First-party source ${rel} contains forbidden extern fn outside quarantined pg-sys*/pg-ffi* crates`, 'no-ffi');
      }
    }

    const isProd = crateRoots.has(rel) || !/(?:^|\/)(?:tests|benches|examples)\//.test(rel);
    if (!isProd) continue;
    const prodMasked = stripCfgTestBlocks(masked);
    const canLaunch =
      (owner !== null && launcherCrateNames.has(owner)) ||
      launcherBinRoots.has(rel) ||
      /(?:^|\/)src\/bin\/(?:pg[_-]?ctl|initdb|pg[_-]?upgrade|pg[_-]?rewind|pg[_-]?createsubscriber|psql|pgbench|createdb|dropdb|createuser|dropuser|vacuumdb|reindexdb|clusterdb)(?:\.rs|\/main\.rs)$/i.test(rel);
    if (
      !canLaunch &&
      (/\bprocess\s*::\s*(?:Command|\*|\{[^}]*\bCommand\b[^}]*\})/.test(prodMasked) ||
        /\bCommand\s*::\s*new\s*\(/.test(prodMasked))
    ) {
      failPolicy(
        `First-party source ${rel} spawns external processes via Command outside CLI launcher targets or quarantined pg-sys*/pg-ffi* crates`,
        'no-shellout',
      );
    }
    for (const m of prodMasked.matchAll(/\binclude!\s*\(\s*([^)]*)\)/g)) {
      const arg = source.slice(m.index + m[0].indexOf('(') + 1, m.index + m[0].length - 1).trim();
      const literal = /^"([^"]+)"$/.exec(arg);
      if (!literal || /(?:^|\/)(?:\.\.|tests|benches|examples)(?:\/|$)/.test(literal[1]) || literal[1].startsWith('/')) {
        failPolicy(`First-party production source ${rel} uses disallowed include!(${arg})`, 'no-nonprod-include');
      }
    }
  }

  return {
    rustFiles: rsFiles.length,
    crateRoots: crateRoots.size,
    lockPackages: metadata.packages.length,
    containedUnsafeFiles,
  };
}
