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
]);

const FORBIDDEN_SHELLOUT_TOOLS = new Set([
  'tar',
  'bsdtar',
  'gtar',
  'gnutar',
  'cpio',
  'bsdcpio',
  'unzip',
  'bsdunzip',
  'zip',
  'gzip',
  'gunzip',
  'zcat',
  'bzip2',
  'bunzip2',
  'bzcat',
  'xz',
  'unxz',
  'xzcat',
  'lzma',
  'unlzma',
  'zstd',
  'unzstd',
  'zstdcat',
  'lz4',
  'unlz4',
  'lzip',
  'lzop',
  'unrar',
  'rar',
  '7z',
  '7za',
  '7zr',
  'ar',
  'compress',
  'uncompress',
  'uuencode',
  'uudecode',
  'lrzip',
  'grzip',
  'sh',
  'bash',
  'zsh',
  'cmd',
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

function stripTomlComment(line: string): string {
  let quote: string | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === '\\' && quote === '"') index += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '#') {
      return line.slice(0, index);
    }
  }
  return line;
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
  const characters = source.split('');
  const blank = (start: number, end: number): void => {
    for (let index = start; index < end; index += 1) {
      if (characters[index] !== '\n') characters[index] = ' ';
    }
  };
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '/' && source[index + 1] === '/') {
      let end = source.indexOf('\n', index);
      if (end === -1) end = source.length;
      blank(index, end);
      index = end;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      let depth = 1;
      let end = index + 2;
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
      blank(index, end);
      index = end;
      continue;
    }
    const previous = index === 0 ? '' : source[index - 1];
    if (!/[a-zA-Z0-9_]/.test(previous)) {
      const raw = /^(?:b|c)?r(#*)"/.exec(source.slice(index, index + 24));
      if (raw) {
        const terminator = `"${'#'.repeat(raw[1].length)}`;
        const closing = source.indexOf(terminator, index + raw[0].length);
        const end = closing === -1 ? source.length : closing + terminator.length;
        blank(index, end);
        index = end;
        continue;
      }
    }
    if (char === '"') {
      let end = index + 1;
      while (end < source.length) {
        if (source[end] === '\\') end += 2;
        else if (source[end] === '"') {
          end += 1;
          break;
        } else {
          end += 1;
        }
      }
      blank(index, end);
      index = end;
      continue;
    }
    const charEnd = charLiteralEnd(source, index);
    if (charEnd !== -1) {
      blank(index, charEnd);
      index = charEnd;
      continue;
    }
    index += 1;
  }
  return characters.join('');
}

function stripRustCommentsOnly(source: string): string {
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
      let end = source.indexOf('\n', i);
      if (end === -1) end = source.length;
      blank(i, end);
      i = end;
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
        i = closing === -1 ? source.length : closing + term.length;
        continue;
      }
    }
    if (ch === '"') {
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') i += 2;
        else if (source[i] === '"') {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    const charEnd = charLiteralEnd(source, i);
    if (charEnd !== -1) {
      i = charEnd;
      continue;
    }
    i += 1;
  }
  return chars.join('');
}

function stripCfgTestBlocks(commentFree: string, masked: string): string {
  const chars = commentFree.split('');
  const pattern = /#\[\s*cfg\s*\(\s*test\s*\)\s*\]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(masked)) !== null) {
    let cursor = match.index + match[0].length;
    while (cursor < masked.length && masked[cursor] !== '{' && masked[cursor] !== ';') cursor += 1;
    if (cursor >= masked.length) break;
    if (masked[cursor] === ';') {
      for (let i = match.index; i <= cursor; i += 1) {
        if (chars[i] !== '\n') chars[i] = ' ';
      }
      continue;
    }
    let depth = 0;
    let end = cursor;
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
    for (let i = match.index; i < end; i += 1) {
      if (chars[i] !== '\n') chars[i] = ' ';
    }
    pattern.lastIndex = end;
  }
  return chars.join('');
}

function declaredCrateRootPaths(manifest: string): string[] {
  const paths: string[] = [];
  let section = '';
  for (const raw of manifest.split(/\r?\n/)) {
    const line = stripTomlComment(raw);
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

function isCrateRootRelative(rel: string): boolean {
  return (
    /(?:^|\/)src\/lib\.rs$/.test(rel) ||
    /(?:^|\/)src\/main\.rs$/.test(rel) ||
    /(?:^|\/)src\/bin\/[^/]+\.rs$/.test(rel) ||
    /(?:^|\/)src\/bin\/[^/]+\/main\.rs$/.test(rel)
  );
}

function isProductionSourceRelative(rel: string, crateRoots: ReadonlySet<string>): boolean {
  if (crateRoots.has(rel)) return true;
  return (
    rel.endsWith('.rs') &&
    !/(?:^|\/)tests\//.test(rel) &&
    !/(?:^|\/)benches\//.test(rel) &&
    !/(?:^|\/)examples\//.test(rel)
  );
}

function parseCargoLockPackages(content: string): string[] {
  const names: string[] = [];
  let inPackage = false;
  for (const raw of content.split(/\r?\n/)) {
    const line = stripTomlComment(raw).trim();
    if (line === '[[package]]') {
      inPackage = true;
      continue;
    }
    if (line.startsWith('[')) {
      inPackage = false;
      continue;
    }
    if (!inPackage) continue;
    const match = /^name\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')$/.exec(line);
    if (match) names.push(match[1] ?? match[2]);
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
        if (IGNORED_DIRECTORIES.has(entry.name)) continue;
        queue.push(child);
      } else if (entry.isFile()) {
        allFiles.push(child);
      }
    }
  }
  allFiles.sort();

  const fileSet = new Set(allFiles);
  const crateRoots = new Set<string>();
  for (const rel of allFiles) {
    if (isCrateRootRelative(rel)) crateRoots.add(rel);
    if (rel === 'Cargo.toml' || rel.endsWith('/Cargo.toml')) {
      const manifest = await readFile(join(resolvedTarget, rel), 'utf8');
      const base = rel === 'Cargo.toml' ? '' : rel.slice(0, -'/Cargo.toml'.length);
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
      const prodSource = stripCfgTestBlocks(stripRustCommentsOnly(source), masked);
      const commandPattern = /\bCommand\s*::\s*new\s*\(\s*"([^"]+)"\s*\)/g;
      let cmdMatch: RegExpExecArray | null;
      while ((cmdMatch = commandPattern.exec(prodSource)) !== null) {
        const invoked = cmdMatch[1].split(/[\\/]/).pop()?.toLowerCase() ?? '';
        if (FORBIDDEN_SHELLOUT_TOOLS.has(invoked)) {
          throw new MismatchError(`First-party source ${rel} shells out to forbidden external binary ${cmdMatch[1]}`, {
            caseId: 'workspace-safety-and-policy',
            phaseId: 'no-shellout',
          });
        }
      }
      const includePattern = /\binclude!\s*\(\s*"([^"]+)"\s*\)/g;
      let incMatch: RegExpExecArray | null;
      while ((incMatch = includePattern.exec(prodSource)) !== null) {
        if (/(?:^|\/)(?:\.\.|tests|benches|examples)(?:\/|$)/.test(incMatch[1])) {
          throw new MismatchError(`First-party production source ${rel} includes non-production file ${incMatch[1]}`, {
            caseId: 'workspace-safety-and-policy',
            phaseId: 'no-nonprod-include',
          });
        }
      }
      const prodMasked = stripCfgTestBlocks(masked, masked);
      if (
        /\bprocess\s*::\s*(?:Command|\*|\{[^}]*\bCommand\b[^}]*\})/.test(prodMasked) ||
        /\bCommand\s*::\s*new\s*\(/.test(prodMasked)
      ) {
        throw new MismatchError(`First-party production source ${rel} spawns external processes via Command`, {
          caseId: 'workspace-safety-and-policy',
          phaseId: 'no-shellout',
        });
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
  const lockContent = await readFile(lockPath, 'utf8');
  const lockPackages = parseCargoLockPackages(lockContent);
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
  };
}
