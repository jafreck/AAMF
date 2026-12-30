import { type PgWireClient, compareOutcomes } from './pgwire.ts';
import { md5Hex, sha256 } from './util.ts';

export interface SltCondition {
  kind: 'onlyif' | 'skipif';
  target: string;
}

export interface SltStatementRecord {
  kind: 'statement';
  filename: string;
  line: number;
  conditions: SltCondition[];
  expectOk: boolean;
  errorPattern: string | null;
  sql: string;
}

export interface SltQueryRecord {
  kind: 'query';
  filename: string;
  line: number;
  conditions: SltCondition[];
  types: string;
  sortMode: string;
  label: string | null;
  hashThreshold: number;
  sql: string;
  expectedLines: string[];
}

export type SltRecord = SltStatementRecord | SltQueryRecord;

export interface SltRunOutcome {
  ok: boolean;
  executed: number;
  digest: string;
  failure?: string;
}

function byteCompare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

export function parseSltScript(content: string, filename = 'inline.slt'): SltRecord[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const records: SltRecord[] = [];
  let hashThreshold = 8;
  let index = 0;
  while (index < lines.length) {
    const lineNum = index + 1;
    const raw = lines[index].trim();
    if (!raw || raw.startsWith('#')) {
      index += 1;
      continue;
    }
    if (raw === 'halt') break;
    if (raw.startsWith('hash-threshold ')) {
      const value = Number(raw.slice('hash-threshold '.length).trim());
      if (Number.isInteger(value) && value >= 0) hashThreshold = value;
      index += 1;
      continue;
    }
    const conditions: SltCondition[] = [];
    while (index < lines.length) {
      const cond = lines[index].trim();
      if (cond.startsWith('onlyif ') || cond.startsWith('skipif ')) {
        const [kind, target] = cond.split(/\s+/, 2);
        conditions.push({ kind: kind as 'onlyif' | 'skipif', target: target.toLowerCase() });
        index += 1;
      } else break;
    }
    if (index >= lines.length) break;
    const headerLine = index + 1;
    const header = lines[index].trim();
    index += 1;
    if (header.startsWith('statement ')) {
      const spec = header.slice('statement '.length).trim();
      const sqlLines: string[] = [];
      while (index < lines.length && lines[index].trim() !== '' && lines[index].trim() !== '----') {
        sqlLines.push(lines[index]);
        index += 1;
      }
      const expectOk = spec === 'ok';
      const errorPattern = spec.startsWith('error') ? spec.slice('error'.length).trim() : null;
      records.push({
        kind: 'statement',
        filename,
        line: headerLine,
        conditions,
        expectOk,
        errorPattern,
        sql: sqlLines.join('\n').trim(),
      });
    } else if (header.startsWith('query ')) {
      const parts = header.slice('query '.length).trim().split(/\s+/);
      const types = parts[0] ?? '';
      const sortMode = parts[1] ?? 'nosort';
      const label = parts[2] ?? null;
      const sqlLines: string[] = [];
      while (index < lines.length && lines[index].trim() !== '----' && lines[index].trim() !== '') {
        sqlLines.push(lines[index]);
        index += 1;
      }
      const expectedLines: string[] = [];
      if (index < lines.length && lines[index].trim() === '----') {
        index += 1;
        while (index < lines.length && lines[index].trim() !== '') {
          expectedLines.push(lines[index]);
          index += 1;
        }
      }
      records.push({
        kind: 'query',
        filename,
        line: headerLine,
        conditions,
        types,
        sortMode,
        label,
        hashThreshold,
        sql: sqlLines.join('\n').trim(),
        expectedLines,
      });
    } else {
      throw new Error(`Unsupported sqllogictest directive at ${filename}:${lineNum}: ${header}`);
    }
  }
  return records;
}

function shouldRunForPostgres(conditions: readonly SltCondition[]): boolean {
  for (const cond of conditions) {
    if (cond.kind === 'onlyif' && cond.target !== 'postgresql') return false;
    if (cond.kind === 'skipif' && cond.target === 'postgresql') return false;
  }
  return true;
}

function formatSltInteger(text: string): string {
  const trimmed = text.trim();
  if (/^[+-]?\d+$/.test(trimmed)) {
    return BigInt(trimmed).toString();
  }
  const decimal = /^([+-]?\d+)\.\d+$/.exec(trimmed);
  if (decimal) {
    return BigInt(decimal[1]).toString();
  }
  return trimmed;
}

function formatSltValue(value: string | null | undefined, typeCode: string): string {
  if (value === null || value === undefined) return 'NULL';
  const text = String(value);
  if (typeCode === 'I') return formatSltInteger(text);
  if (typeCode === 'R') {
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) return text;
    return (Object.is(parsed, -0) ? 0 : parsed).toFixed(3);
  }
  if (text === '') return '(empty)';
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? '@' : text[i];
  }
  return out;
}

export function formatSltResult(
  rows: ReadonlyArray<ReadonlyArray<string | null>>,
  types: string,
  sortMode: string,
): { values: string[]; hash: string; count: number } {
  const width = types.length;
  const formattedRows = rows.map(row => row.map((cell, index) => formatSltValue(cell, types[index] ?? 'T')));
  if (sortMode === 'rowsort') {
    formattedRows.sort((left, right) => {
      const len = Math.max(left.length, right.length);
      for (let i = 0; i < len; i += 1) {
        const cmp = byteCompare(left[i] ?? '', right[i] ?? '');
        if (cmp !== 0) return cmp;
      }
      return 0;
    });
  }
  const values: string[] = [];
  for (const row of formattedRows) {
    for (let index = 0; index < (width || row.length); index += 1) {
      values.push(row[index] ?? 'NULL');
    }
  }
  if (sortMode === 'valuesort') values.sort(byteCompare);
  const payload = values.length > 0 ? `${values.join('\n')}\n` : '';
  return {
    values,
    hash: md5Hex(Buffer.from(payload, 'utf8')),
    count: values.length,
  };
}

export async function runSltSuite(
  client: PgWireClient,
  content: string,
  options: { filename?: string; refClient?: PgWireClient | null } = {},
): Promise<SltRunOutcome> {
  const filename = options.filename ?? 'suite.slt';
  const refClient = options.refClient ?? null;
  const records = parseSltScript(content, filename);
  const labels = new Map<string, string>();
  const trace: string[] = [];
  let executed = 0;
  for (const record of records) {
    if (!shouldRunForPostgres(record.conditions)) continue;
    executed += 1;
    const candOutcome = await client.query(record.sql);
    if (refClient) {
      const refOutcome = await refClient.query(record.sql);
      const diff = compareOutcomes(refOutcome, candOutcome, {
        ordered: record.kind === 'query' && record.sortMode === 'nosort',
        checkTags: false,
      });
      if (diff) {
        return {
          ok: false,
          executed,
          digest: sha256(trace.join('\n')),
          failure: `${filename}:${record.line} differential mismatch: ${diff}`,
        };
      }
    }
    if (record.kind === 'statement') {
      trace.push(`S:${record.line}:${candOutcome.ok ? 'ok' : candOutcome.error?.sqlstate ?? 'err'}`);
      if (record.expectOk && !candOutcome.ok) {
        return {
          ok: false,
          executed,
          digest: sha256(trace.join('\n')),
          failure: `${filename}:${record.line} expected statement ok, got [${candOutcome.error?.sqlstate}] ${candOutcome.error?.message}`,
        };
      }
      if (!record.expectOk && candOutcome.ok) {
        return {
          ok: false,
          executed,
          digest: sha256(trace.join('\n')),
          failure: `${filename}:${record.line} expected statement error, but succeeded`,
        };
      }
      if (!record.expectOk && record.errorPattern) {
        const target = `${candOutcome.error?.sqlstate ?? ''} ${candOutcome.error?.message ?? ''}`;
        if (!new RegExp(record.errorPattern, 'i').test(target)) {
          return {
            ok: false,
            executed,
            digest: sha256(trace.join('\n')),
            failure: `${filename}:${record.line} error "${target.trim()}" did not match /${record.errorPattern}/`,
          };
        }
      }
    } else {
      if (!candOutcome.ok) {
        return {
          ok: false,
          executed,
          digest: sha256(trace.join('\n')),
          failure: `${filename}:${record.line} query failed: [${candOutcome.error?.sqlstate}] ${candOutcome.error?.message}`,
        };
      }
      const rows = candOutcome.results[0]?.rows ?? [];
      const actual = formatSltResult(rows, record.types, record.sortMode);
      trace.push(`Q:${record.line}:${actual.count}:${actual.hash}`);
      if (record.label) {
        const prior = labels.get(record.label);
        if (prior && prior !== actual.hash) {
          return {
            ok: false,
            executed,
            digest: sha256(trace.join('\n')),
            failure: `${filename}:${record.line} label ${record.label} hash ${actual.hash} differed from prior ${prior}`,
          };
        }
        labels.set(record.label, actual.hash);
      }
      if (record.expectedLines.length === 1) {
        const hashMatch = /^(\d+)\s+values hashing to ([0-9a-f]{32})$/.exec(record.expectedLines[0].trim());
        if (hashMatch) {
          const expectedCount = Number(hashMatch[1]);
          const expectedHash = hashMatch[2];
          if (actual.count !== expectedCount || actual.hash !== expectedHash) {
            return {
              ok: false,
              executed,
              digest: sha256(trace.join('\n')),
              failure: `${filename}:${record.line} expected ${expectedCount} values hashing to ${expectedHash}, got ${actual.count} values hashing to ${actual.hash}`,
            };
          }
          continue;
        }
      }
      if (record.expectedLines.length > 0) {
        const expected = record.expectedLines.map(line => line.trim());
        if (JSON.stringify(actual.values) !== JSON.stringify(expected)) {
          return {
            ok: false,
            executed,
            digest: sha256(trace.join('\n')),
            failure: `${filename}:${record.line} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual.values)}`,
          };
        }
      }
    }
  }
  return { ok: true, executed, digest: sha256(trace.join('\n')) };
}
