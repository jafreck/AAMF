import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, readFile, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPAIR_IGNORED_DIRECTORIES = new Set(['.git', '.aamf', '.cargo', 'node_modules', 'target']);

export class Mismatch extends Error {
  exitCode = 1;
  constructor(message, details = {}) {
    super(message);
    this.caseId = details.caseId;
    this.phaseId = details.phaseId;
  }
}

export class SetupError extends Error {
  exitCode = 2;
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

export function canonicalJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : JSON.stringify(String(value));
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  throw new TypeError(`Unsupported value for canonical JSON: ${typeof value}`);
}

export function firstDiff(expected, actual, path = '$') {
  if (Object.is(expected, actual)) return null;
  if (typeof expected !== typeof actual || expected === null || actual === null) {
    return `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      return `${path}: expected ${Array.isArray(expected) ? 'array' : typeof expected}, got ${Array.isArray(actual) ? 'array' : typeof actual}`;
    }
    if (expected.length !== actual.length) {
      return `${path}.length: expected ${expected.length}, got ${actual.length}`;
    }
    for (let index = 0; index < expected.length; index += 1) {
      const diff = firstDiff(expected[index], actual[index], `${path}[${index}]`);
      if (diff) return diff;
    }
    return null;
  }
  if (isPlainObject(expected) && isPlainObject(actual)) {
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
    for (const key of keys) {
      if (expected[key] === undefined && actual[key] === undefined) continue;
      if (!Object.hasOwn(expected, key)) return `${path}.${key}: unexpected property ${JSON.stringify(actual[key])}`;
      if (!Object.hasOwn(actual, key)) return `${path}.${key}: missing property (expected ${JSON.stringify(expected[key])})`;
      const diff = firstDiff(expected[key], actual[key], `${path}.${key}`);
      if (diff) return diff;
    }
    return null;
  }
  return `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
}

export async function fileExists(filePath) {
  try { await access(filePath, constants.F_OK); return true; } catch { return false; }
}

export async function executableExists(filePath) {
  try {
    await access(filePath, constants.X_OK);
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

export function defaultExec(command, args, options = {}) {
  const defaultTimeout = options.isSetup ? 600_000 : 60_000;
  const result = spawnSync(command, args, {
    encoding: options.encoding ?? 'utf8',
    input: options.input,
    cwd: options.cwd,
    env: options.env ?? process.env,
    timeout: options.timeoutMs ?? defaultTimeout,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
  });
  if (result.error) {
    if (result.error.code === 'ENOENT') throw new SetupError(`Executable not found: ${command}`);
    if (result.error.code === 'ETIMEDOUT') {
      if (options.isSetup) throw new SetupError(`Setup command timed out: ${command} ${args.join(' ')}`);
      throw new Mismatch(`Command timed out: ${command} ${args.join(' ')}`);
    }
    throw new SetupError(`Failed to execute ${command}: ${result.error.message}`);
  }
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? (options.encoding === null ? Buffer.alloc(0) : ''),
    stderr: result.stderr ?? (options.encoding === null ? Buffer.alloc(0) : ''),
  };
}

export function assertNoCrash(result, label, caseId, phaseId) {
  if (result.signal) {
    throw new Mismatch(`${label} terminated by signal ${result.signal}: ${String(result.stderr).slice(0, 400)}`, { caseId, phaseId });
  }
  if (result.status === 101 || /panicked at|fatal runtime error|SIGSEGV|SIGABRT/i.test(String(result.stderr))) {
    throw new Mismatch(`${label} panicked or aborted (exit ${result.status}): ${String(result.stderr).slice(0, 400)}`, { caseId, phaseId });
  }
}

export async function snapshotDirectory(root, options = {}) {
  const includeMtime = Boolean(options.includeMtime);
  const entries = [];
  const rootReal = await realpath(root);
  const inodes = new Map();
  let nextLinkGroup = 1;
  async function walk(relative) {
    const current = relative ? join(root, relative) : root;
    const items = await readdir(current, { withFileTypes: true });
    items.sort((left, right) => left.name.localeCompare(right.name));
    for (const item of items) {
      const rel = relative ? `${relative}/${item.name}` : item.name;
      const full = join(root, rel);
      const info = await lstat(full);
      const mtimePart = includeMtime ? { mtime: Math.floor(info.mtimeMs / 1000) } : {};
      if (info.isSymbolicLink()) {
        const target = await readlink(full);
        entries.push({ path: rel, type: 'symlink', target });
      } else if (info.isDirectory()) {
        const resolved = await realpath(full);
        if (resolved !== rootReal && !resolved.startsWith(`${rootReal}${sep}`)) {
          throw new Mismatch(`Extracted directory escaped root: ${rel} -> ${resolved}`);
        }
        entries.push({ path: rel, type: 'dir', mode: info.mode & 0o777, ...mtimePart });
        await walk(rel);
      } else if (info.isFile()) {
        const data = await readFile(full);
        const key = `${info.dev}:${info.ino}`;
        let hardlinkGroup = null;
        if (info.nlink > 1) {
          if (!inodes.has(key)) inodes.set(key, nextLinkGroup++);
          hardlinkGroup = inodes.get(key);
        }
        entries.push({
          path: rel,
          type: 'file',
          mode: info.mode & 0o777,
          size: data.length,
          sha256: sha256(data),
          hardlinkGroup,
          ...mtimePart,
        });
      } else {
        entries.push({ path: rel, type: 'other', mode: info.mode & 0o777 });
      }
    }
  }
  await walk('');
  return entries;
}

export function decodeUuencode(text) {
  const lines = text.split(/\r?\n/);
  const chunks = [];
  let active = false;
  for (const line of lines) {
    if (!active) {
      if (/^begin\s+[0-7]{3,4}\s+.+$/.test(line)) active = true;
      continue;
    }
    if (line === 'end') break;
    if (line.length === 0 || line === '`' || line === ' ') continue;
    const count = (line.charCodeAt(0) - 32) & 0x3f;
    if (count === 0) continue;
    const out = Buffer.alloc(count);
    let written = 0;
    for (let cursor = 1; cursor < line.length && written < count; cursor += 4) {
      const c0 = (line.charCodeAt(cursor) - 32) & 0x3f;
      const c1 = ((line.charCodeAt(cursor + 1) || 32) - 32) & 0x3f;
      const c2 = ((line.charCodeAt(cursor + 2) || 32) - 32) & 0x3f;
      const c3 = ((line.charCodeAt(cursor + 3) || 32) - 32) & 0x3f;
      if (written < count) out[written++] = ((c0 << 2) | (c1 >> 4)) & 0xff;
      if (written < count) out[written++] = (((c1 & 0x0f) << 4) | (c2 >> 2)) & 0xff;
      if (written < count) out[written++] = (((c2 & 0x03) << 6) | c3) & 0xff;
    }
    chunks.push(out);
  }
  if (!active) throw new SetupError('Invalid uuencoded payload: missing begin header');
  return Buffer.concat(chunks);
}

export function encodeUuencode(name, buffer) {
  const lines = [`begin 644 ${name}`];
  const encodeChar = value => String.fromCharCode((value & 0x3f) === 0 ? 96 : (value & 0x3f) + 32);
  for (let offset = 0; offset < buffer.length; offset += 45) {
    const slice = buffer.subarray(offset, Math.min(offset + 45, buffer.length));
    let line = encodeChar(slice.length);
    for (let index = 0; index < slice.length; index += 3) {
      const b0 = slice[index] ?? 0;
      const b1 = slice[index + 1] ?? 0;
      const b2 = slice[index + 2] ?? 0;
      line += encodeChar(b0 >> 2);
      line += encodeChar(((b0 & 0x03) << 4) | (b1 >> 4));
      line += encodeChar(((b1 & 0x0f) << 2) | (b2 >> 6));
      line += encodeChar(b2 & 0x3f);
    }
    lines.push(line);
  }
  lines.push('`', 'end', '');
  return Buffer.from(lines.join('\n'), 'utf8');
}

export function encodeBase64Archive(name, buffer) {
  const b64 = buffer.toString('base64');
  const wrapped = b64.match(/.{1,76}/g) ?? [];
  return Buffer.from([`begin-base64 644 ${name}`, ...wrapped, '====', ''].join('\n'), 'utf8');
}

function normalizeRepoPath(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!normalized) return null;
  const parts = normalized.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) return null;
  return normalized;
}

async function existingRepoPath(target, targetReal, value) {
  const normalized = normalizeRepoPath(value);
  if (!normalized) return null;
  const absolute = resolve(target, normalized);
  if (absolute !== target && !absolute.startsWith(`${target}${sep}`)) return null;
  let real;
  try { real = await realpath(absolute); } catch { return null; }
  if (real !== targetReal && !real.startsWith(`${targetReal}${sep}`)) return null;
  return normalized;
}

function stripTomlComment(line) {
  let quote = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === '\\' && quote === '"') index += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '#') return line.slice(0, index);
  }
  return line;
}

function tomlStrings(text) {
  const values = [];
  const pattern = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    values.push(match[1] !== undefined ? match[1].replace(/\\(["\\])/g, '$1') : match[2]);
  }
  return values;
}

function workspaceMembers(manifest) {
  const members = [];
  let section = '';
  let collecting = null;
  for (const raw of manifest.split(/\r?\n/)) {
    const line = stripTomlComment(raw);
    if (collecting !== null) {
      collecting += `\n${line}`;
      if (line.includes(']')) {
        members.push(...tomlStrings(collecting));
        collecting = null;
      }
      continue;
    }
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (header) {
      section = header[1].trim();
      continue;
    }
    if (section !== 'workspace') continue;
    const entry = /^\s*members\s*=\s*(.*)$/.exec(line);
    if (!entry) continue;
    const value = entry[1].trim();
    if (!value.startsWith('[')) continue;
    if (value.includes(']')) members.push(...tomlStrings(value));
    else collecting = value;
  }
  return members;
}

async function expandWorkspaceMember(target, member) {
  if (!/[*?]/.test(member)) return [member];
  const escapeLiteral = part => part.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  let current = [''];
  for (const part of member.split('/')) {
    const next = [];
    const pattern = part.includes('*') || part.includes('?')
      ? new RegExp(`^${escapeLiteral(part).replace(/\*/g, '.*').replace(/\?/g, '.')}$`)
      : null;
    for (const base of current) {
      if (!pattern) {
        next.push(base ? `${base}/${part}` : part);
        continue;
      }
      let entries;
      try { entries = await readdir(base ? join(target, base) : target, { withFileTypes: true }); }
      catch { continue; }
      for (const entry of entries) {
        if (entry.isDirectory() && pattern.test(entry.name)) next.push(base ? `${base}/${entry.name}` : entry.name);
      }
    }
    current = next;
  }
  return current;
}

async function cargoManifestDirectories(target, targetReal) {
  const directories = [];
  const queue = [{ rel: '', depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < 4000) {
    const { rel, depth } = queue.shift();
    visited += 1;
    let entries;
    try { entries = await readdir(rel ? join(target, rel) : target, { withFileTypes: true }); }
    catch { continue; }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth >= 4 || REPAIR_IGNORED_DIRECTORIES.has(entry.name) || entry.name.startsWith('.')) continue;
        queue.push({ rel: child, depth: depth + 1 });
      } else if (entry.isFile() && entry.name === 'Cargo.toml' && rel) {
        const existing = await existingRepoPath(target, targetReal, rel);
        if (existing && !directories.includes(existing)) directories.push(existing);
      }
    }
  }
  return directories.sort((left, right) => left.localeCompare(right));
}

export async function repairPathsFor(target) {
  let targetReal;
  let targetStat;
  try {
    targetStat = await stat(target);
    targetReal = await realpath(target);
  } catch { return []; }
  if (!targetStat.isDirectory()) return [];
  const paths = [];
  const add = async value => {
    const existing = await existingRepoPath(target, targetReal, value);
    if (existing && !paths.includes(existing)) paths.push(existing);
  };
  let manifest = null;
  try { manifest = await readFile(join(target, 'Cargo.toml'), 'utf8'); }
  catch { manifest = null; }
  let derived = false;
  if (manifest !== null) {
    await add('Cargo.toml');
    await add('Cargo.lock');
    for (const raw of workspaceMembers(manifest)) {
      const member = normalizeRepoPath(raw);
      if (!member) continue;
      for (const expanded of await expandWorkspaceMember(target, member)) {
        const normalized = normalizeRepoPath(expanded);
        if (!normalized) continue;
        const directory = await existingRepoPath(target, targetReal, normalized);
        if (!directory) continue;
        await add(directory);
        await add(`${directory}/Cargo.toml`);
        derived = true;
      }
    }
    const uncommented = manifest.split(/\r?\n/).map(stripTomlComment).join('\n');
    if (/^\s*\[package\]\s*$/m.test(uncommented)) {
      await add('src');
      await add('tests');
      if (paths.includes('src') || paths.includes('tests')) derived = true;
    }
  }
  if (!derived) {
    for (const directory of await cargoManifestDirectories(target, targetReal)) {
      await add(directory);
      await add(`${directory}/Cargo.toml`);
      derived = true;
    }
  }
  if (!derived) {
    for (const name of ['src', 'crates', 'packages', 'tests']) {
      await add(name);
      if (paths.includes(name)) derived = true;
    }
  }
  return paths;
}

export function mismatchFindingId(error) {
  const parts = ['oracle-mismatch'];
  if (isNonEmptyString(error.caseId)) parts.push(error.caseId);
  if (isNonEmptyString(error.phaseId)) parts.push(error.phaseId);
  const cleaned = parts.join('.').replace(/[^a-zA-Z0-9_.-]+/g, '-').replace(/^[^a-zA-Z0-9]+/, '');
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(cleaned) ? cleaned : 'oracle-mismatch';
}

export async function formatMismatchEnvelope(target, error) {
  let repairPaths = [];
  if (target) {
    try { repairPaths = await repairPathsFor(target); }
    catch { repairPaths = []; }
  }
  const context = [error.caseId, error.phaseId].filter(isNonEmptyString).join('/');
  const finding = {
    id: mismatchFindingId(error),
    severity: 'major',
    category: 'behavior',
    message: `${context ? `Oracle mismatch in ${context}: ` : ''}${String(error.message ?? 'Oracle behavior differs from C libarchive reference').trim()}`,
  };
  if (repairPaths.length > 0) finding.repairPaths = repairPaths;
  return `RAA_ORACLE_FINDINGS_V1 ${JSON.stringify({ findings: [finding] })}`;
}

export async function resolveCandidateBinary(target, name, env = process.env) {
  const roots = [];
  for (const variable of ['CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET_DIR']) {
    if (isNonEmptyString(env[variable])) roots.push(resolve(target, env[variable]));
  }
  roots.push(join(target, 'target'));
  for (const root of roots) {
    for (const profile of ['debug', 'release']) {
      const candidate = join(root, profile, name);
      if (await executableExists(candidate)) return candidate;
    }
  }
  throw new SetupError(`Missing candidate binary ${name} under ${roots.join(', ')}`);
}
