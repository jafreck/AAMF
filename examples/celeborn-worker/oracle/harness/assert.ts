import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { MismatchError, SetupError } from '../client/session.ts';
import type { OpenStreamResult } from '../client/worker-client.ts';
import { STATUS_CODE_NAME } from '../wire/frame.ts';
import { type CelebornBatch, formatByteDiff, parseMapRecords } from '../wire/batch.ts';
import type { PbStreamHandler } from '../wire/transport.ts';

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new MismatchError(message);
}

export function assertStatus(actual: number, expected: number, context: string): void {
  if (actual !== expected) {
    throw new MismatchError(
      `${context}: expected status ${STATUS_CODE_NAME[expected] ?? expected} (${expected}), got ${STATUS_CODE_NAME[actual] ?? actual} (${actual})`,
    );
  }
}

export function assertBytesEqual(expected: Uint8Array, actual: Uint8Array, label: string): void {
  if (!Buffer.from(expected).equals(Buffer.from(actual))) {
    throw new MismatchError(formatByteDiff(expected, actual, label));
  }
}

export function assertMapRecordPayloads(raw: Buffer, expectedPayloads: readonly Buffer[], label: string): void {
  const records = parseMapRecords(raw);
  assert(
    records.length === expectedPayloads.length,
    `${label}: expected ${expectedPayloads.length} map record(s), got ${records.length}`,
  );
  for (let i = 0; i < expectedPayloads.length; i += 1) {
    assertBytesEqual(expectedPayloads[i], records[i].payload, `${label} record[${i}]`);
  }
}

export function assertExactMapRecords(
  raw: Buffer,
  expected: readonly { partitionId?: number; attemptId: number; batchId: number; payload: Buffer }[],
  label: string,
): CelebornBatch[] {
  const parsed = parseMapRecords(raw);
  assert(
    parsed.length === expected.length,
    `${label}: expected ${expected.length} map record(s), got ${parsed.length} (${raw.length}B)`,
  );
  for (let i = 0; i < expected.length; i += 1) {
    const exp = expected[i];
    const act = parsed[i];
    if (exp.partitionId !== undefined) {
      assert(
        act.mapId === exp.partitionId,
        `${label}[${i}]: expected partitionId=${exp.partitionId}, got ${act.mapId}`,
      );
    }
    assert(act.attemptId === exp.attemptId, `${label}[${i}]: expected attemptId=${exp.attemptId}, got ${act.attemptId}`);
    assert(act.batchId === exp.batchId, `${label}[${i}]: expected batchId=${exp.batchId}, got ${act.batchId}`);
    assertBytesEqual(exp.payload, act.payload, `${label}[${i}] payload`);
  }
  return parsed;
}

export function requireOpenStream(result: OpenStreamResult, label: string): PbStreamHandler {
  if (!result.ok) throw new MismatchError(`${label}: ${result.error}`);
  return result.handler;
}

export function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function buildPropertiesText(properties: Record<string, string>): string {
  return (
    Object.entries(properties)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') + '\n'
  );
}

export async function listFilesRecursive(root: string): Promise<string[]> {
  const result: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) result.push(relative(root, full).split(sep).join('/'));
    }
  }
  await walk(root);
  return result;
}

export function tailLog(output: string, maxLines = 25, maxChars = 2000): string {
  const trimmed = output.trim();
  if (!trimmed) return '';
  const lines = trimmed.split(/\r?\n/);
  const tail = lines.slice(-maxLines).join('\n');
  return tail.length > maxChars ? tail.slice(-maxChars) : tail;
}

export interface WaitForOptions {
  timeoutMs: number;
  intervalMs?: number;
  description: string;
  checkAlive?: () => void;
  diagnostics?: () => string;
}

export async function waitFor<T>(predicate: () => Promise<T> | T, options: WaitForOptions): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  const intervalMs = options.intervalMs ?? 100;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    options.checkAlive?.();
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      if (error instanceof SetupError) throw error;
      lastError = error;
    }
    await delay(intervalMs);
  }
  const suffix = lastError ? `\nLast error: ${errorMessage(lastError)}` : '';
  const diag = options.diagnostics ? `\n${options.diagnostics()}` : '';
  throw new MismatchError(`Timed out after ${options.timeoutMs}ms waiting for ${options.description}${suffix}${diag}`);
}
