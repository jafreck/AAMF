import { describe, expect, it } from 'vitest';
import {
  ContainerInfoSchema,
  DynamicConfigResponseSchema,
  LoggersResponseSchema,
  ThreadStackResponseSchema,
} from '../client/openapi.ts';
import { MismatchError } from '../client/session.ts';
import { assertExactTaggedRecords } from '../client/shuffle-client.ts';
import { assertMapRecordPayloads } from '../harness/assert.ts';
import { buildMapRecord, parseMapRecords } from '../wire/batch.ts';

describe('oracle integrity assertions and schemas', () => {
  it('verifies exact tagged shuffle records regardless of mapper order and catches truncation, duplication, and leaks', () => {
    const entries = [
      { token: 'lz4-M0-A0-R0-P0', repeat: 3 },
      { token: 'lz4-M1-A0-R0-P0', repeat: 2 },
    ];
    const reordered = Buffer.from(
      [
        'lz4-M1-A0-R0-P0#0\n',
        'lz4-M1-A0-R0-P0#1\n',
        'lz4-M0-A0-R0-P0#0\n',
        'lz4-M0-A0-R0-P0#1\n',
        'lz4-M0-A0-R0-P0#2\n',
      ].join(''),
      'utf8',
    );
    expect(() => assertExactTaggedRecords(reordered, entries, 'reordered', ['DISCARD-M0-A0'])).not.toThrow();

    const truncated = Buffer.from(
      [
        'lz4-M1-A0-R0-P0#0\n',
        'lz4-M0-A0-R0-P0#0\n',
        'lz4-M0-A0-R0-P0#1\n',
        'lz4-M0-A0-R0-P0#2\n',
      ].join(''),
      'utf8',
    );
    expect(() => assertExactTaggedRecords(truncated, entries, 'truncated')).toThrow(MismatchError);

    const duplicated = Buffer.from(
      [
        'lz4-M1-A0-R0-P0#0\n',
        'lz4-M1-A0-R0-P0#0\n',
        'lz4-M0-A0-R0-P0#0\n',
        'lz4-M0-A0-R0-P0#1\n',
        'lz4-M0-A0-R0-P0#2\n',
      ].join(''),
      'utf8',
    );
    expect(() => assertExactTaggedRecords(duplicated, entries, 'duplicated')).toThrow(MismatchError);

    const corrupted = Buffer.from(
      [
        'lz4-M1-A0-R0-P0#0\n',
        'lz4-M1-A0-R0-P0#X\n',
        'lz4-M0-A0-R0-P0#0\n',
        'lz4-M0-A0-R0-P0#1\n',
        'lz4-M0-A0-R0-P0#2\n',
      ].join(''),
      'utf8',
    );
    expect(() => assertExactTaggedRecords(corrupted, entries, 'corrupted')).toThrow(MismatchError);

    const leaked = Buffer.concat([reordered, Buffer.from('DISCARD-M0-A0#0\n', 'utf8')]);
    expect(() => assertExactTaggedRecords(leaked, entries, 'leaked', ['DISCARD-M0-A0'])).toThrow(MismatchError);
  });

  it('parses big-endian map partition records and rejects truncated or mismatched payloads', () => {
    const p0 = Buffer.from('map-payload-0', 'utf8');
    const p1 = Buffer.from('map-payload-1', 'utf8');
    const framed = Buffer.concat([buildMapRecord(1, 0, 10, p0), buildMapRecord(1, 0, 11, p1)]);

    const parsed = parseMapRecords(framed);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].mapId).toBe(1);
    expect(parsed[0].batchId).toBe(10);
    expect(parsed[0].payload.equals(p0)).toBe(true);
    expect(parsed[1].batchId).toBe(11);
    expect(parsed[1].payload.equals(p1)).toBe(true);

    expect(() => assertMapRecordPayloads(framed, [p0, p1], 'valid map')).not.toThrow();
    expect(() => assertMapRecordPayloads(framed, [p0], 'extra record')).toThrow(MismatchError);
    expect(() => assertMapRecordPayloads(framed, [p0, Buffer.from('wrong', 'utf8')], 'bad payload')).toThrow(
      MismatchError,
    );
    expect(() => parseMapRecords(framed.subarray(0, framed.length - 1))).toThrow();
  });

  it('enforces worker_rest_v1 OpenAPI schemas for loggers, thread_dump, container_info, and dynamic conf', () => {
    expect(LoggersResponseSchema.safeParse({ loggers: [{ name: '', level: 'INFO' }] }).success).toBe(true);
    expect(LoggersResponseSchema.safeParse({ loggers: [{ wrong: 123 }] }).success).toBe(false);

    expect(
      ThreadStackResponseSchema.safeParse({
        threadStacks: [{ threadId: 1, threadName: 'main', threadState: 'RUNNABLE', stackTrace: ['a.b(C.java:1)'] }],
      }).success,
    ).toBe(true);
    expect(ThreadStackResponseSchema.safeParse({ threadStacks: ['not-an-object'] }).success).toBe(false);

    expect(ContainerInfoSchema.safeParse({ containerName: null, containerTags: ['a'] }).success).toBe(true);
    expect(ContainerInfoSchema.safeParse({ containerTags: 'not-an-array' }).success).toBe(false);

    expect(
      DynamicConfigResponseSchema.safeParse({
        configs: [{ level: 'SYSTEM', desc: null, configs: [{ name: 'k', value: 'v' }] }],
      }).success,
    ).toBe(true);
    expect(DynamicConfigResponseSchema.safeParse({ configs: [{ level: 'INVALID' }] }).success).toBe(false);
  });
});
