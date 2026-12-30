import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { MismatchError, SetupError } from './errors.ts';
import type { AuditSummary } from './types.ts';
import { fileExists } from './util.ts';

const IGNORED_DIRECTORIES = new Set(['.git', '.aamf', '.raa', '.cargo', 'node_modules', 'target']);

const ALLOWED_SYS_CRATES = new Set(['windows-sys', 'linux-raw-sys', 'js-sys']);

export const TRANSITIVE_PROHIBITED_CRATES: readonly string[] = Object.freeze([
  'libarchive',
  'libarchive2',
  'libarchive-sys',
  'libarchive3-sys',
  'compress-tools',
  'tar',
  'tokio-tar',
  'astral-tokio-tar',
  'zip',
  'zip-extract',
  'rc-zip',
  'async-zip',
  'rawzip',
  'ripunzip',
  'piz',
  'sevenz-rust',
  'sevenz-rust2',
  'cpio',
  'cpio-archive',
  'ar',
  'xar',
  'mtree',
  'cab',
  'delharc',
  'lha',
  'rpm',
  'rpm-rs',
  'iso9660',
  'warc',
  'warc-nom-parser',
  'unrar',
  'unrar-sys',
  'rar',
  'libz-sys',
  'libz-ng-sys',
  'cloudflare-zlib-sys',
  'libdeflate-sys',
  'libdeflater',
  'bzip2',
  'bzip2-sys',
  'zstd',
  'zstd-safe',
  'zstd-sys',
  'lzma-sys',
  'liblzma-sys',
  'xz2',
  'lz4',
  'lzzzz',
  'lz4-sys',
  'lzo',
  'rust-lzo',
  'minilzo',
  'lzo-sys',
  'liblzo2-sys',
  'libb2-sys',
  'brotli-sys',
  'openssl',
  'openssl-sys',
  'native-tls',
  'ring',
  'aws-lc-sys',
  'iconv-sys',
  'libxml2-sys',
  'expat-sys',
  'libacl-sys',
  'nix',
  'memmap2',
  'memmap',
  'io-uring',
  'bindgen',
  'cxx',
  'cc',
  'cmake',
  'pkg-config',
  'vcpkg',
  'autotools',
  'nasm-rs',
  'system-deps',
  'metadeps',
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
  const pattern = /#\[\s*cfg\s*\(\s*test\s*\)\s*\]/g;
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

function stripTomlComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        quote = null;
      }
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return raw.slice(0, i);
    }
  }
  return raw;
}

function decodeTomlString(match: RegExpExecArray): string {
  return match[1] !== undefined ? match[1].replace(/\\(["\\])/g, '$1') : match[2];
}

function declaredCrateRootPaths(manifest: string): string[] {
  const paths: string[] = [];
  let section = '';
  for (const raw of manifest.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '');
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*$/.exec(line);
    if (header) {
      section = header[1].trim();
      continue;
    }
    if (section !== 'lib' && section !== 'bin') continue;
    const entry = /^\s*path\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(line);
    if (entry) paths.push((entry[1] ?? entry[2]).replace(/\\(["\\])/g, '$1'));
  }
  return paths;
}

function declaredPackageName(manifest: string): string | null {
  let section = '';
  for (const raw of manifest.split(/\r?\n/)) {
    const line = stripTomlComment(raw);
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*$/.exec(line);
    if (header) {
      section = header[1].trim();
      continue;
    }
    if (section !== 'package') continue;
    const entry = /^\s*name\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*$/.exec(line);
    if (entry) return decodeTomlString(entry);
  }
  return null;
}

function declaredCustomBuildScript(manifest: string): string | null {
  let section = '';
  for (const raw of manifest.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '');
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*$/.exec(line);
    if (header) {
      section = header[1].trim();
      continue;
    }
    if (section !== 'package') continue;
    const entry = /^\s*build\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(line);
    if (entry) return (entry[1] ?? entry[2]).replace(/\\(["\\])/g, '$1');
  }
  return null;
}

function declaredDependencyPaths(manifest: string): string[] {
  const paths: string[] = [];
  let section = '';
  const isDepSection = (name: string): boolean =>
    name === 'dependencies' ||
    name === 'dev-dependencies' ||
    name === 'build-dependencies' ||
    name === 'workspace.dependencies' ||
    name.startsWith('dependencies.') ||
    name.startsWith('dev-dependencies.') ||
    name.startsWith('build-dependencies.') ||
    name.startsWith('workspace.dependencies.') ||
    name.startsWith('patch.') ||
    /\.dependencies(?:\.|$)|\.dev-dependencies(?:\.|$)|\.build-dependencies(?:\.|$)/.test(name);
  for (const raw of manifest.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '');
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*$/.exec(line);
    if (header) {
      section = header[1].trim();
      continue;
    }
    if (!isDepSection(section)) continue;
    const inlineMatches = line.matchAll(/\bpath\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/g);
    for (const match of inlineMatches) {
      paths.push((match[1] ?? match[2]).replace(/\\(["\\])/g, '$1'));
    }
  }
  return paths;
}

function isCrateRootRelative(rel: string): boolean {
  return /(?:^|\/)src\/(?:lib\.rs|main\.rs|bin\/[^/]+\.rs|bin\/[^/]+\/main\.rs)$/.test(rel);
}

function isProductionSourceRelative(rel: string, crateRoots: ReadonlySet<string>): boolean {
  if (crateRoots.has(rel)) return true;
  return rel.endsWith('.rs') && !/(?:^|\/)(?:tests|benches|examples)\//.test(rel);
}

interface CargoLockPackage {
  readonly name: string;
  readonly source: string | null;
}

function parseCargoLockPackages(content: string): CargoLockPackage[] {
  const packages: CargoLockPackage[] = [];
  let inPackage = false;
  let name: string | null = null;
  let source: string | null = null;
  const flush = (): void => {
    if (name !== null) packages.push({ name, source });
    name = null;
    source = null;
  };
  for (const raw of content.split(/\r?\n/)) {
    const line = stripTomlComment(raw).trim();
    if (/^\[\[\s*package\s*\]\]$/.test(line)) {
      flush();
      inPackage = true;
      continue;
    }
    if (line.startsWith('[')) {
      flush();
      inPackage = false;
      continue;
    }
    if (!inPackage) continue;
    const nameMatch = /^name\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')$/.exec(line);
    if (nameMatch) name = decodeTomlString(nameMatch);
    const sourceMatch = /^source\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')$/.exec(line);
    if (sourceMatch) source = decodeTomlString(sourceMatch);
  }
  flush();
  return packages;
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
  const firstPartyPackages = new Set<string>();
  for (const rel of allFiles) {
    if (isCrateRootRelative(rel)) crateRoots.add(rel);
    if (rel === 'Cargo.toml' || rel.endsWith('/Cargo.toml')) {
      const manifest = await readFile(join(resolvedTarget, rel), 'utf8');
      const pkgName = declaredPackageName(manifest);
      if (pkgName) firstPartyPackages.add(normalizeCrateName(pkgName));
      const base = rel === 'Cargo.toml' ? '' : rel.slice(0, -'/Cargo.toml'.length);
      const customBuild = declaredCustomBuildScript(manifest);
      if (customBuild !== null) {
        throw new MismatchError(`First-party manifest ${rel} declares forbidden custom build script ${customBuild}`, {
          caseId: 'workspace-safety-and-policy',
          phaseId: 'no-build-rs',
        });
      }
      const manifestDir = base ? join(resolvedTarget, base) : resolvedTarget;
      for (const depPath of declaredDependencyPaths(manifest)) {
        const resolvedDep = resolve(manifestDir, depPath);
        if (resolvedDep !== resolvedTarget && !resolvedDep.startsWith(`${resolvedTarget}/`)) {
          throw new MismatchError(`Manifest ${rel} references external path dependency ${depPath}`, {
            caseId: 'workspace-safety-and-policy',
            phaseId: 'no-external-path-dep',
          });
        }
      }
      for (const declared of declaredCrateRootPaths(manifest)) {
        const normalized = normalizeRepoPath(base ? `${base}/${declared}` : declared);
        if (normalized && fileSet.has(normalized)) crateRoots.add(normalized);
      }
    }
  }

  const rsFiles = allFiles.filter(file => file.endsWith('.rs'));
  if (rsFiles.length === 0) {
    throw new MismatchError('Target workspace contains no Rust source files', {
      caseId: 'workspace-safety-and-policy',
      phaseId: 'missing-sources',
    });
  }

  for (const rel of rsFiles) {
    if (/(?:^|\/)build\.rs$/.test(rel)) {
      throw new MismatchError(`First-party build script ${rel} is forbidden in pure safe Rust workspace`, {
        caseId: 'workspace-safety-and-policy',
        phaseId: 'no-build-rs',
      });
    }
    const source = await readFile(join(resolvedTarget, rel), 'utf8');
    const masked = maskRust(source);
    if (crateRoots.has(rel) && !/#!\[\s*forbid\s*\([^)]*\bunsafe_code\b[^)]*\)\s*\]/.test(masked)) {
      throw new MismatchError(`Crate root ${rel} is missing #![forbid(unsafe_code)]`, {
        caseId: 'workspace-safety-and-policy',
        phaseId: 'forbid-unsafe',
      });
    }
    if (/#\s*!?\s*\[\s*(?:allow|warn|expect)\s*\([^)]*\bunsafe_code\b[^)]*\)\s*\]/.test(masked)) {
      throw new MismatchError(`First-party source ${rel} relaxes unsafe_code lint`, {
        caseId: 'workspace-safety-and-policy',
        phaseId: 'no-unsafe-allow',
      });
    }
    if (/\bunsafe\b/.test(masked)) {
      throw new MismatchError(`First-party source ${rel} contains forbidden unsafe code`, {
        caseId: 'workspace-safety-and-policy',
        phaseId: 'no-unsafe',
      });
    }
    if (/\bextern\s+(?:fn\b|\{)/.test(masked)) {
      throw new MismatchError(`First-party source ${rel} contains forbidden extern FFI declaration`, {
        caseId: 'workspace-safety-and-policy',
        phaseId: 'no-ffi',
      });
    }
    if (isProductionSourceRelative(rel, crateRoots)) {
      const prodMasked = stripCfgTestBlocks(masked);
      if (
        /\bprocess\s*::\s*(?:Command|\*|\{[^}]*\bCommand\b[^}]*\})/.test(prodMasked) ||
        /\bCommand\s*::\s*new\s*\(/.test(prodMasked)
      ) {
        throw new MismatchError(`First-party production source ${rel} spawns external processes via Command`, {
          caseId: 'workspace-safety-and-policy',
          phaseId: 'no-shellout',
        });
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
  for (const pkg of lockPackages) {
    const normalized = normalizeCrateName(pkg.name);
    const isFirstParty = pkg.source === null && firstPartyPackages.has(normalized);
    if (!isFirstParty && prohibitedSet.has(normalized)) {
      throw new MismatchError(`Cargo.lock contains prohibited crate ${pkg.name}`, {
        caseId: 'workspace-safety-and-policy',
        phaseId: 'prohibited-lockfile-crate',
      });
    }
    if (normalized.endsWith('-sys') && !ALLOWED_SYS_CRATES.has(normalized)) {
      throw new MismatchError(`Cargo.lock contains prohibited native -sys crate ${pkg.name}`, {
        caseId: 'workspace-safety-and-policy',
        phaseId: 'prohibited-sys-crate',
      });
    }
  }

  return {
    rustFiles: rsFiles.length,
    crateRoots: crateRoots.size,
    lockPackages: lockPackages.length,
  };
}
