import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, lstat, readFile, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { MismatchError, SetupError } from './errors.ts';
import {
  REQUIRED_BINARIES,
  type BinaryName,
  type BinarySet,
  type CargoProfile,
  type ExecOptions,
  type ExecResult,
  type SnapshotEntry,
  type ZipWireExpectation,
} from './types.ts';

const CRC32_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  CRC32_TABLE[index] = value >>> 0;
}

export function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function firstDiff(expected: unknown, actual: unknown, path = '$'): string | null {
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
      if (!Object.hasOwn(expected, key)) {
        return `${path}.${key}: unexpected property ${JSON.stringify(actual[key])}`;
      }
      if (!Object.hasOwn(actual, key)) {
        return `${path}.${key}: missing property (expected ${JSON.stringify(expected[key])})`;
      }
      const diff = firstDiff(expected[key], actual[key], `${path}.${key}`);
      if (diff) return diff;
    }
    return null;
  }
  return `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function executableExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.X_OK);
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

export function defaultExec(command: string, args: string[], options: ExecOptions = {}): ExecResult {
  const defaultTimeout = options.isSetup ? 600_000 : 60_000;
  const result =
    options.encoding === null
      ? spawnSync(command, args, {
          input: options.input,
          cwd: options.cwd,
          env: options.env ?? process.env,
          timeout: options.timeoutMs ?? defaultTimeout,
          maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
        })
      : spawnSync(command, args, {
          encoding: options.encoding ?? 'utf8',
          input: options.input,
          cwd: options.cwd,
          env: options.env ?? process.env,
          timeout: options.timeoutMs ?? defaultTimeout,
          maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
        });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new SetupError(`Executable not found: ${command}`);
    if (code === 'ETIMEDOUT') {
      if (options.isSetup) throw new SetupError(`Setup command timed out: ${command} ${args.join(' ')}`);
      throw new MismatchError(`Command timed out: ${command} ${args.join(' ')}`);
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

export function asUtf8(value: string | Buffer): string {
  return Buffer.isBuffer(value) ? value.toString('utf8') : value;
}

export function asBuffer(value: string | Buffer): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
}

export function assertNoCrash(result: ExecResult, label: string, caseId?: string, phaseId?: string): void {
  const stderr = asUtf8(result.stderr);
  if (result.signal) {
    throw new MismatchError(`${label} terminated by signal ${result.signal}: ${stderr.slice(0, 400)}`, {
      caseId,
      phaseId,
    });
  }
  if (result.status === 101 || /panicked at|fatal runtime error|SIGSEGV|SIGABRT/i.test(stderr)) {
    throw new MismatchError(`${label} panicked or aborted (exit ${result.status}): ${stderr.slice(0, 400)}`, {
      caseId,
      phaseId,
    });
  }
}

export function mustExec(
  exec: (command: string, args: string[], options?: ExecOptions) => ExecResult,
  command: string,
  args: string[],
  meta: { label: string; caseId?: string; phaseId?: string; options?: ExecOptions },
): ExecResult {
  const res = exec(command, args, meta.options);
  assertNoCrash(res, meta.label, meta.caseId, meta.phaseId);
  if (res.status !== 0) {
    throw new MismatchError(`${meta.label} failed (exit ${res.status}): ${asUtf8(res.stderr).slice(0, 400)}`, {
      caseId: meta.caseId,
      phaseId: meta.phaseId,
    });
  }
  return res;
}

export function assertZipWireMetadata(
  buffer: Buffer,
  expected: ZipWireExpectation,
  caseId?: string,
  phaseId?: string,
): void {
  let eocdOffset = -1;
  const searchStart = Math.max(0, buffer.length - 65557);
  for (let cursor = buffer.length - 22; cursor >= searchStart; cursor -= 1) {
    if (buffer.readUInt32LE(cursor) === 0x06054b50 && cursor + 22 + buffer.readUInt16LE(cursor + 20) === buffer.length) {
      eocdOffset = cursor;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new MismatchError('ZIP archive missing End of Central Directory', { caseId, phaseId });
  }
  let sawZip64 = false;
  let totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  let cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (eocdOffset >= 20 && buffer.readUInt32LE(eocdOffset - 20) === 0x07064b50) {
    sawZip64 = true;
    const z64 = Number(buffer.readBigUInt64LE(eocdOffset - 12));
    if (z64 < 0 || z64 + 56 > buffer.length || buffer.readUInt32LE(z64) !== 0x06064b50) {
      throw new MismatchError('Invalid ZIP64 EOCD record', { caseId, phaseId });
    }
    totalEntries = Number(buffer.readBigUInt64LE(z64 + 32));
    cdOffset = Number(buffer.readBigUInt64LE(z64 + 48));
  }
  const methods = new Set<number>();
  const aesStrengths = new Set<number>();
  let cursor = cdOffset;
  for (let index = 0; index < totalEntries && cursor + 46 <= eocdOffset; index += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) break;
    methods.add(buffer.readUInt16LE(cursor + 10));
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const extra = buffer.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen);
    for (let pos = 0; pos + 4 <= extra.length; ) {
      const tag = extra.readUInt16LE(pos);
      const size = extra.readUInt16LE(pos + 2);
      if (tag === 0x0001) sawZip64 = true;
      if (tag === 0x9901 && size >= 7 && pos + 4 + size <= extra.length) {
        if (extra.subarray(pos + 6, pos + 8).toString('ascii') === 'AE') aesStrengths.add(extra[pos + 8]);
      }
      pos += 4 + size;
    }
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  if (expected.requireZip64 && !sawZip64) {
    throw new MismatchError('Expected ZIP64 structures in ZIP output', { caseId, phaseId });
  }
  if (expected.expectedMethod !== undefined && !methods.has(expected.expectedMethod)) {
    throw new MismatchError(
      `Expected ZIP compression method ${expected.expectedMethod}, saw [${[...methods].join(',')}]`,
      { caseId, phaseId },
    );
  }
  if (expected.expectedAesStrength !== undefined && !aesStrengths.has(expected.expectedAesStrength)) {
    throw new MismatchError(
      `Expected WinZip AES strength ${expected.expectedAesStrength}, saw [${[...aesStrengths].join(',')}]`,
      { caseId, phaseId },
    );
  }
}

export async function snapshotDirectory(
  root: string,
  options: { includeMtime?: boolean; checkSparse?: boolean } = {},
): Promise<SnapshotEntry[]> {
  const includeMtime = Boolean(options.includeMtime);
  const checkSparse = Boolean(options.checkSparse);
  const entries: SnapshotEntry[] = [];
  const rootReal = await realpath(root);
  const inodes = new Map<string, number>();
  let nextLinkGroup = 1;

  async function walk(relative: string): Promise<void> {
    const current = relative ? join(root, relative) : root;
    const items = await readdir(current, { withFileTypes: true });
    items.sort((left, right) => left.name.localeCompare(right.name));
    for (const item of items) {
      const rel = relative ? `${relative}/${item.name}` : item.name;
      const full = join(root, rel);
      const info = await lstat(full, { bigint: true });
      const mtimeSec = Number(info.mtimeNs / 1_000_000_000n);
      const mtimeNsec = Number(((info.mtimeNs % 1_000_000_000n) + 1_000_000_000n) % 1_000_000_000n);
      const mtimePart = includeMtime ? { mtime: mtimeSec, mtimeNsec } : {};
      const permMode = Number(info.mode & 0o7777n);
      if (info.isSymbolicLink()) {
        const target = await readlink(full);
        entries.push({ path: rel, type: 'symlink', target });
      } else if (info.isDirectory()) {
        const resolved = await realpath(full);
        if (resolved !== rootReal && !resolved.startsWith(`${rootReal}${sep}`)) {
          throw new MismatchError(`Extracted directory escaped root: ${rel} -> ${resolved}`);
        }
        entries.push({ path: rel, type: 'dir', mode: permMode, ...mtimePart });
        await walk(rel);
      } else if (info.isFile()) {
        const data = await readFile(full);
        const key = `${info.dev}:${info.ino}`;
        let hardlinkGroup: number | null = null;
        if (info.nlink > 1n) {
          if (!inodes.has(key)) inodes.set(key, nextLinkGroup++);
          hardlinkGroup = inodes.get(key) ?? null;
        }
        const sparsePart = checkSparse ? { isSparseOnDisk: info.blocks * 512n < info.size } : {};
        entries.push({
          path: rel,
          type: 'file',
          mode: permMode,
          size: data.length,
          sha256: sha256(data),
          hardlinkGroup,
          ...mtimePart,
          ...sparsePart,
        });
      } else {
        entries.push({ path: rel, type: 'other', mode: permMode });
      }
    }
  }

  await walk('');
  return entries;
}

export function decodeUuencode(text: string): Buffer {
  const lines = text.split(/\r?\n/);
  const chunks: Buffer[] = [];
  const base64Lines: string[] = [];
  let mode: 'uu' | 'base64' | null = null;
  for (const line of lines) {
    if (!mode) {
      if (/^begin\s+[0-7]{3,4}\s+.+$/.test(line)) mode = 'uu';
      else if (/^begin-base64\s+[0-7]{3,4}\s+.+$/.test(line)) mode = 'base64';
      continue;
    }
    if (mode === 'base64') {
      if (line === '====') break;
      const trimmed = line.trim();
      if (trimmed.length > 0) base64Lines.push(trimmed);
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
  if (!mode) throw new SetupError('Invalid uuencoded payload: missing begin header');
  return mode === 'base64' ? Buffer.from(base64Lines.join(''), 'base64') : Buffer.concat(chunks);
}

export function encodeUuencode(name: string, buffer: Buffer): Buffer {
  const lines = [`begin 644 ${name}`];
  const encodeChar = (value: number): string => String.fromCharCode((value & 0x3f) === 0 ? 96 : (value & 0x3f) + 32);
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

export function encodeBase64Archive(name: string, buffer: Buffer): Buffer {
  const b64 = buffer.toString('base64');
  const wrapped = b64.match(/.{1,76}/g) ?? [];
  return Buffer.from([`begin-base64 644 ${name}`, ...wrapped, '====', ''].join('\n'), 'utf8');
}

export async function makeWritableRecursive(root: string): Promise<void> {
  let info;
  try {
    info = await lstat(root);
  } catch {
    return;
  }
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await chmod(root, (info.mode & 0o777) | 0o700).catch(() => undefined);
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      await makeWritableRecursive(join(root, entry.name));
    }
  } else if (info.isFile()) {
    await chmod(root, (info.mode & 0o777) | 0o600).catch(() => undefined);
  }
}

export async function resolveBinariesFromDir(dir: string): Promise<BinarySet> {
  const resolved: Partial<BinarySet> = {};
  for (const name of REQUIRED_BINARIES) {
    const binPath = join(dir, name);
    if (!(await executableExists(binPath))) {
      throw new SetupError(`Missing required binary ${name} in ${dir}`);
    }
    resolved[name] = binPath;
  }
  return resolved as BinarySet;
}

export async function resolveCandidateBinary(
  target: string,
  name: BinaryName,
  env: NodeJS.ProcessEnv = process.env,
  preferredProfile: CargoProfile | null = null,
): Promise<string> {
  const roots: string[] = [];
  for (const variable of ['CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET_DIR']) {
    const dir = env[variable];
    if (!isNonEmptyString(dir)) continue;
    roots.push(resolve(dir));
    roots.push(resolve(target, dir));
  }
  roots.push(join(target, 'target'));
  roots.push(target);
  const profiles: CargoProfile[] = preferredProfile ? [preferredProfile] : ['debug', 'release'];
  const tried: string[] = [];
  for (const root of new Set(roots)) {
    for (const profile of profiles) {
      const candidate = join(root, profile, name);
      tried.push(candidate);
      if (await executableExists(candidate)) return candidate;
    }
  }
  throw new SetupError(`Missing candidate binary ${name}; tried: ${tried.join(', ')}`);
}

export async function resolveCandidateBinaries(
  target: string,
  env: NodeJS.ProcessEnv = process.env,
  profile: CargoProfile | null = null,
): Promise<BinarySet> {
  const resolved: Partial<BinarySet> = {};
  for (const name of REQUIRED_BINARIES) {
    resolved[name] = await resolveCandidateBinary(target, name, env, profile);
  }
  return resolved as BinarySet;
}

export function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
