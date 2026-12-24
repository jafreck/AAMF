import '../../shared/memory-workspace-fs.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { fileEvidenceReader } from '../../../src/observability/evidence.ts';

it('bounds file evidence and distinguishes absent, unavailable, unreadable and not-included', async () => {
  const root = resolve('evidence');
  mkdirSync(root, { recursive: true });
  writeFileSync(resolve(root, 'diagnostic.log'), 'abcdef');
  const reader = fileEvidenceReader(root);
  expect(await reader.read(undefined)).toEqual({ state: 'unavailable' });
  expect(await reader.read({ kind: 'diagnostic', path: 'missing' })).toEqual({ state: 'absent' });
  expect(await reader.read({ kind: 'diagnostic', path: '../outside' })).toEqual({ state: 'unreadable' });
  expect(await reader.read({ kind: 'diagnostic', path: 'diagnostic.log', included: false })).toEqual({ state: 'not-included' });
  expect(await reader.read({ kind: 'transcript', path: 'diagnostic.log' }, { offline: true })).toEqual({ state: 'not-included' });
  expect(await reader.read({ kind: 'diagnostic', path: 'diagnostic.log' }, { limit: 3 }))
    .toEqual({ state: 'available', value: 'abc', bytes: 3, truncated: true });
  expect(await reader.read({ kind: 'diagnostic', path: 'diagnostic.log' }))
    .toEqual({ state: 'available', value: 'abcdef', bytes: 6, truncated: false });
  await expect(reader.read({ kind: 'diagnostic', path: 'diagnostic.log' }, { limit: 0 })).rejects.toThrow(/limit/);
});

it('returns only complete UTF-8 characters within a bounded evidence read', async () => {
  const root = resolve('utf8-evidence');
  mkdirSync(root, { recursive: true });
  writeFileSync(resolve(root, 'diagnostic.log'), 'é例');
  const reader = fileEvidenceReader(root);
  expect(await reader.read({ kind: 'diagnostic', path: 'diagnostic.log' }, { limit: 4 }))
    .toEqual({ state: 'available', value: 'é', bytes: 2, truncated: true });
});
