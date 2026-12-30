import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { MismatchError, SetupError } from './errors.ts';
import type { AuditSummary } from './types.ts';
import { fileExists } from './util.ts';

const IGNORED_DIRECTORIES = new Set(['.git', '.raa', '.aamf', '.cargo', 'node_modules', 'target']);

export const CONTAINED_UNSAFE_CRATE = 'pg-sys-io';

const PROCESS_LAUNCHER_CRATES = new Set(['pg-ctl', 'initdb', CONTAINED_UNSAFE_CRATE]);

const ALLOWED_SYS_CRATES = new Set([
  'windows-sys',
  'linux-raw-sys',
  'js-sys',
  'aws-lc-sys',
  'aws-lc-fips-sys',
  'zstd-sys',
  'core-foundation-sys',
  'security-framework-sys',
]);

export const TRANSITIVE_PROHIBITED_CRATES: readonly string[] = Object.freeze([
  'arrow',
  'bindgen',
  'cxx',
  'datafusion',
  'datafusion-sql',
  'duckdb',
  'fjall',
  'glommio',
  'gluesql',
  'heed',
  'io-uring',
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
  'pg-query',
  'pg-query-sys',
  'pgwire',
  'polars',
  'postgres',
  'postgres-protocol',
  'postgres-types',
  'pq-sys',
  'redb',
  'rocksdb',
  'rusqlite',
  'sled',
  'sqlparser',
  'sqlx-postgres',
  'tokio-postgres',
  'tokio-uring',
  'turso',
]);

function normalizeCrateName(name: string): string {
  return name.toLowerCase().replaceAll('_', '-');
}

function normalizeRepoPath(value: string): string | null {
  const normalized = value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!normalized) return null;
  const parts = normalized.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) return null;
  return normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function charLiteralEnd(source: string, index: number): number {
  if (source[index] !== "'") return -1;
  if (source[index + 1] === '\\') {
    const scan = index + 2;
    if (source[scan] === 'u' && source[scan + 1] === '{') {
      const close = source.indexOf('}', scan + 2);
      if (close !== -1 && source[close + 1] === "'") return close + 2;
    } else if (source[scan] === 'x' && source[scan + 3] === "'") {
      return scan + 4;
    } else if (source[scan + 1] === "'") {
      return scan + 2;
    }
  } else if (source[index + 2] === "'" && source[index + 1] !== '\n') {
    return index + 3;
  }
  return -1;
}

export function maskRust(source: string): string {
  const chars = source.split('');
  const blank = (start: number, end: number): void => {
    for (let i = start; i < end; i += 1) {
      if (chars[i] !== '\n') chars[i] = ' ';
    }
  };
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i);
      blank(i, end === -1 ? source.length : end);
      i = end === -1 ? source.length : end;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      let depth = 1;
      let end = i + 2;
      while (end < source.length && depth > 0) {
        if (source[end] === '/' && source[end + 1] === '*') {
          depth += 1;
          end += 2;
        } else if (source[end] === '*' && source[end + 1] === '/') {
          depth -= 1;
          end += 2;
        } else {
          end += 1;
        }
      }
      blank(i, end);
      i = end;
      continue;
    }
    const prev = i === 0 ? '' : source[i - 1];
    if (!/[a-zA-Z0-9_]/.test(prev)) {
      const raw = /^(?:b|c)?r(#*)"/.exec(source.slice(i, i + 24));
      if (raw) {
        const term = `"${'#'.repeat(raw[1].length)}`;
        const closing = source.indexOf(term, i + raw[0].length);
        const end = closing === -1 ? source.length : closing + term.length;
        blank(i, end);
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      let end = i + 1;
      while (end < source.length) {
        if (source[end] === '\\') end += 2;
        else if (source[end] === '"') {
          end += 1;
          break;
        } else {
          end += 1;
        }
      }
      blank(i, end);
      i = end;
      continue;
    }
    const charEnd = charLiteralEnd(source, i);
    if (charEnd !== -1) {
      blank(i, charEnd);
      i = charEnd;
      continue;
    }
    i += 1;
  }
  return chars.join('');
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
        else if (masked[end] === '}') {
          depth -= 1;
          if (depth === 0) {
            end += 1;
            break;
          }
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

function collectDepPaths(table: unknown, out: string[]): void {
  if (!isRecord(table)) return;
  for (const value of Object.values(table)) {
    if (isRecord(value) && typeof value.path === 'string') {
      out.push(value.path);
    }
  }
}

interface ManifestInfo {
  packageName: string | null;
  customBuild: string | null;
  crateRootPaths: string[];
  depPaths: string[];
}

function inspectCargoManifest(manifestText: string, rel: string): ManifestInfo {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(manifestText) as Record<string, unknown>;
  } catch (error) {
    throw new MismatchError(`Invalid TOML in ${rel}: ${error instanceof Error ? error.message : String(error)}`, {
      caseId: 'workspace-safety-and-policy',
      phaseId: 'invalid-manifest',
    });
  }
  const pkg = isRecord(parsed.package) ? parsed.package : null;
  const packageName = pkg && typeof pkg.name === 'string' ? normalizeCrateName(pkg.name) : null;
  const customBuild = pkg && typeof pkg.build === 'string' ? pkg.build : null;
  const crateRootPaths: string[] = [];
  if (isRecord(parsed.lib) && typeof parsed.lib.path === 'string') {
    crateRootPaths.push(parsed.lib.path);
  }
  if (Array.isArray(parsed.bin)) {
    for (const item of parsed.bin) {
      if (isRecord(item) && typeof item.path === 'string') crateRootPaths.push(item.path);
    }
  }
  const depPaths: string[] = [];
  for (const section of ['dependencies', 'dev-dependencies', 'build-dependencies']) {
    collectDepPaths(parsed[section], depPaths);
  }
  if (isRecord(parsed.workspace)) {
    collectDepPaths(parsed.workspace.dependencies, depPaths);
  }
  if (isRecord(parsed.target)) {
    for (const targetTable of Object.values(parsed.target)) {
      if (!isRecord(targetTable)) continue;
      for (const section of ['dependencies', 'dev-dependencies', 'build-dependencies']) {
        collectDepPaths(targetTable[section], depPaths);
      }
    }
  }
  if (isRecord(parsed.patch)) {
    for (const patchTable of Object.values(parsed.patch)) {
      collectDepPaths(patchTable, depPaths);
    }
  }
  return { packageName, customBuild, crateRootPaths, depPaths };
}

function isCrateRootRelative(rel: string): boolean {
  return /(?:^|\/)src\/(?:lib\.rs|main\.rs|bin\/[^/]+\.rs|bin\/[^/]+\/main\.rs)$/.test(rel);
}

function isProductionSourceRelative(rel: string, crateRoots: ReadonlySet<string>): boolean {
  if (crateRoots.has(rel)) return true;
  return rel.endsWith('.rs') && !/(?:^|\/)(?:tests|benches|examples)\//.test(rel);
}

function resolveOwningPackage(rel: string, crateDirs: ReadonlyArray<{ dir: string; name: string }>): string | null {
  for (const entry of crateDirs) {
    if (entry.dir === '' || rel.startsWith(`${entry.dir}/`)) return entry.name;
  }
  return null;
}

function isProcessLauncherSource(rel: string, ownerPackage: string | null): boolean {
  if (ownerPackage && PROCESS_LAUNCHER_CRATES.has(ownerPackage)) return true;
  return /(?:^|\/)src\/bin\/(?:pg[_-]?ctl|initdb)(?:\.rs|\/main\.rs)$/i.test(rel);
}

function parseCargoLockPackages(content: string): string[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(content) as Record<string, unknown>;
  } catch (error) {
    throw new MismatchError(`Invalid Cargo.lock TOML: ${error instanceof Error ? error.message : String(error)}`, {
      caseId: 'workspace-safety-and-policy',
      phaseId: 'invalid-lockfile',
    });
  }
  const names: string[] = [];
  if (Array.isArray(parsed.package)) {
    for (const item of parsed.package) {
      if (isRecord(item) && typeof item.name === 'string') names.push(item.name);
    }
  }
  return names;
}

export async function auditCandidateWorkspace(target: string): Promise<AuditSummary> {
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

  const allFiles: string[] = [];
  const queue = [''];
  while (queue.length > 0) {
    const rel = queue.pop() ?? '';
    const entries = await readdir(rel ? join(resolvedTarget, rel) : resolvedTarget, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) queue.push(child);
      } else if (entry.isFile()) {
        allFiles.push(child);
      }
    }
  }
  allFiles.sort();

  const fileSet = new Set(allFiles);
  const crateRoots = new Set<string>();
  const crateDirs: Array<{ dir: string; name: string }> = [];
  let containedUnsafeCrates = 0;

  for (const rel of allFiles) {
    if (isCrateRootRelative(rel)) crateRoots.add(rel);
    if (rel === 'Cargo.toml' || rel.endsWith('/Cargo.toml')) {
      const manifest = await readFile(join(resolvedTarget, rel), 'utf8');
      const base = rel === 'Cargo.toml' ? '' : rel.slice(0, -'/Cargo.toml'.length);
      const { packageName, customBuild, crateRootPaths, depPaths } = inspectCargoManifest(manifest, rel);
      if (packageName) {
        crateDirs.push({ dir: base, name: packageName });
        if (packageName === CONTAINED_UNSAFE_CRATE) {
          containedUnsafeCrates += 1;
          if (base === '') {
            throw new MismatchError(
              `Contained unsafe crate ${CONTAINED_UNSAFE_CRATE} must be an isolated workspace member, not the root package`,
              { caseId: 'workspace-safety-and-policy', phaseId: 'contained-unsafe-isolation' },
            );
          }
        }
      }
      if (customBuild !== null) {
        throw new MismatchError(`First-party manifest ${rel} declares forbidden custom build script ${customBuild}`, {
          caseId: 'workspace-safety-and-policy',
          phaseId: 'no-build-rs',
        });
      }
      const manifestDir = base ? join(resolvedTarget, base) : resolvedTarget;
      for (const depPath of depPaths) {
        const resolvedDep = resolve(manifestDir, depPath);
        if (resolvedDep !== resolvedTarget && !resolvedDep.startsWith(`${resolvedTarget}/`)) {
          throw new MismatchError(`Manifest ${rel} references external path dependency ${depPath}`, {
            caseId: 'workspace-safety-and-policy',
            phaseId: 'no-external-path-dep',
          });
        }
      }
      for (const declared of crateRootPaths) {
        const normalized = normalizeRepoPath(base ? `${base}/${declared}` : declared);
        if (normalized && fileSet.has(normalized)) crateRoots.add(normalized);
      }
    }
  }

  if (containedUnsafeCrates > 1) {
    throw new MismatchError(`Workspace defines multiple ${CONTAINED_UNSAFE_CRATE} crates`, {
      caseId: 'workspace-safety-and-policy',
      phaseId: 'contained-unsafe-isolation',
    });
  }

  crateDirs.sort((a, b) => b.dir.length - a.dir.length);

  const rsFiles = allFiles.filter(file => file.endsWith('.rs'));
  if (rsFiles.length === 0) {
    throw new MismatchError('Target workspace contains no Rust source files', {
      caseId: 'workspace-safety-and-policy',
      phaseId: 'missing-sources',
    });
  }

  let containedUnsafeFiles = 0;

  for (const rel of rsFiles) {
    if (/(?:^|\/)build\.rs$/.test(rel)) {
      throw new MismatchError(`First-party build script ${rel} is forbidden in workspace`, {
        caseId: 'workspace-safety-and-policy',
        phaseId: 'no-build-rs',
      });
    }
    const ownerPackage = resolveOwningPackage(rel, crateDirs);
    const isContainedUnsafeCrate = ownerPackage === CONTAINED_UNSAFE_CRATE;
    const source = await readFile(join(resolvedTarget, rel), 'utf8');
    const masked = maskRust(source);

    if (isContainedUnsafeCrate) {
      if (
        crateRoots.has(rel) &&
        !/#!\[\s*(?:deny|forbid)\s*\([^)]*\bunsafe_code\b[^)]*\)\s*\]/.test(masked)
      ) {
        throw new MismatchError(`Crate root ${rel} in ${CONTAINED_UNSAFE_CRATE} is missing #![deny(unsafe_code)]`, {
          caseId: 'workspace-safety-and-policy',
          phaseId: 'deny-unsafe',
        });
      }
      if (/#!\[\s*(?:allow|warn|expect)\s*\([^)]*\bunsafe_code\b[^)]*\)\s*\]/.test(masked)) {
        throw new MismatchError(`Source ${rel} in ${CONTAINED_UNSAFE_CRATE} relaxes unsafe_code at crate/module level`, {
          caseId: 'workspace-safety-and-policy',
          phaseId: 'no-crate-unsafe-allow',
        });
      }
      if (/\bunsafe\b/.test(masked)) containedUnsafeFiles += 1;
    } else {
      if (crateRoots.has(rel) && !/#!\[\s*forbid\s*\([^)]*\bunsafe_code\b[^)]*\)\s*\]/.test(masked)) {
        throw new MismatchError(`Crate root ${rel} is missing #![forbid(unsafe_code)]`, {
          caseId: 'workspace-safety-and-policy',
          phaseId: 'forbid-unsafe',
        });
      }
      if (/#\s*!?\s*\[\s*(?:allow|warn|expect)\s*\([^)]*\bunsafe_code\b[^)]*\)\s*\]/.test(masked)) {
        throw new MismatchError(`First-party source ${rel} relaxes unsafe_code lint outside ${CONTAINED_UNSAFE_CRATE}`, {
          caseId: 'workspace-safety-and-policy',
          phaseId: 'no-unsafe-allow',
        });
      }
      if (/\bunsafe\b/.test(masked)) {
        throw new MismatchError(`First-party source ${rel} contains forbidden unsafe code outside ${CONTAINED_UNSAFE_CRATE}`, {
          caseId: 'workspace-safety-and-policy',
          phaseId: 'no-unsafe',
        });
      }
    }

    if (/\bextern\s*\{/.test(masked)) {
      throw new MismatchError(`First-party source ${rel} contains forbidden extern FFI block`, {
        caseId: 'workspace-safety-and-policy',
        phaseId: 'no-ffi',
      });
    }
    if (!isContainedUnsafeCrate && /\bextern\s+fn\b/.test(masked)) {
      throw new MismatchError(`First-party source ${rel} contains forbidden extern fn outside ${CONTAINED_UNSAFE_CRATE}`, {
        caseId: 'workspace-safety-and-policy',
        phaseId: 'no-ffi',
      });
    }
    if (isProductionSourceRelative(rel, crateRoots)) {
      const prodMasked = stripCfgTestBlocks(masked);
      if (
        !isProcessLauncherSource(rel, ownerPackage) &&
        (/\bprocess\s*::\s*(?:Command|\*|\{[^}]*\bCommand\b[^}]*\})/.test(prodMasked) ||
          /\bCommand\s*::\s*new\s*\(/.test(prodMasked))
      ) {
        throw new MismatchError(
          `First-party source ${rel} spawns external processes via Command outside pg_ctl, initdb, or ${CONTAINED_UNSAFE_CRATE}`,
          { caseId: 'workspace-safety-and-policy', phaseId: 'no-shellout' },
        );
      }
      if (/\binclude!\s*\(/.test(prodMasked)) {
        const includePattern = /\binclude!\s*\(/g;
        let includeExec: RegExpExecArray | null;
        while ((includeExec = includePattern.exec(prodMasked)) !== null) {
          let cursor = includeExec.index + includeExec[0].length;
          let depth = 1;
          while (cursor < prodMasked.length && depth > 0) {
            if (prodMasked[cursor] === '(') depth += 1;
            else if (prodMasked[cursor] === ')') depth -= 1;
            cursor += 1;
          }
          const arg = source.slice(includeExec.index + includeExec[0].length, cursor - 1).trim();
          const literal = /^"([^"]+)"$/.exec(arg);
          if (!literal || /(?:^|\/)(?:\.\.|tests|benches|examples)(?:\/|$)/.test(literal[1]) || literal[1].startsWith('/')) {
            throw new MismatchError(`First-party production source ${rel} uses disallowed include!(${arg})`, {
              caseId: 'workspace-safety-and-policy',
              phaseId: 'no-nonprod-include',
            });
          }
        }
      }
    }
  }

  const prohibitedSet = new Set(TRANSITIVE_PROHIBITED_CRATES.map(normalizeCrateName));
  const lockPath = join(resolvedTarget, 'Cargo.lock');
  if (!(await fileExists(lockPath))) {
    throw new MismatchError('Target workspace is missing committed Cargo.lock', {
      caseId: 'workspace-safety-and-policy',
      phaseId: 'missing-lockfile',
    });
  }
  const lockPackages = parseCargoLockPackages(await readFile(lockPath, 'utf8'));
  for (const pkgName of lockPackages) {
    const normalized = normalizeCrateName(pkgName);
    if (prohibitedSet.has(normalized)) {
      throw new MismatchError(`Cargo.lock contains prohibited crate ${pkgName}`, {
        caseId: 'workspace-safety-and-policy',
        phaseId: 'prohibited-lockfile-crate',
      });
    }
    if (normalized.endsWith('-sys') && !ALLOWED_SYS_CRATES.has(normalized)) {
      throw new MismatchError(`Cargo.lock contains prohibited native -sys crate ${pkgName}`, {
        caseId: 'workspace-safety-and-policy',
        phaseId: 'prohibited-sys-crate',
      });
    }
  }

  return {
    rustFiles: rsFiles.length,
    crateRoots: crateRoots.size,
    lockPackages: lockPackages.length,
    containedUnsafeFiles,
  };
}
