import { describe, expect, it } from 'vitest';
import {
  ConnectionClosedError,
  type HttpResult,
  MismatchError,
  RpcFailureError,
  TlsConnectError,
  TransportTimeoutError,
  parseMasterApi,
  parseWorkerApi,
  validateMasterApi,
  validateWorkerApi,
} from '../client/session.ts';
import { assertExactTaggedRecords } from '../client/shuffle-client.ts';
import { assertExactMapRecords, assertMapRecordPayloads } from '../harness/assert.ts';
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
    expect(() =>
      assertExactMapRecords(
        framed,
        [
          { partitionId: 1, attemptId: 0, batchId: 10, payload: p0 },
          { partitionId: 1, attemptId: 0, batchId: 11, payload: p1 },
        ],
        'exact headers',
      ),
    ).not.toThrow();
    expect(() =>
      assertExactMapRecords(
        framed,
        [
          { partitionId: 1, attemptId: 0, batchId: 99, payload: p0 },
          { partitionId: 1, attemptId: 0, batchId: 11, payload: p1 },
        ],
        'bad batchId',
      ),
    ).toThrow(MismatchError);
    expect(() => assertMapRecordPayloads(framed, [p0], 'extra record')).toThrow(MismatchError);
    expect(() => assertMapRecordPayloads(framed, [p0, Buffer.from('wrong', 'utf8')], 'bad payload')).toThrow(
      MismatchError,
    );
    expect(() => parseMapRecords(framed.subarray(0, framed.length - 1))).toThrow();
  });

  it('validates HTTP JSON responses via generated OpenAPI specs including recursive refs and optional nulls', () => {
    const jsonResult = (json: unknown): HttpResult => ({
      status: 200,
      contentType: 'application/json',
      headers: {},
      body: JSON.stringify(json),
      json,
    });

    const validWorker = {
      host: '127.0.0.1',
      rpcPort: 9097,
      pushPort: 9098,
      fetchPort: 9099,
      replicatePort: 9100,
      internalPort: 0,
      isRegistered: true,
      isShutdown: false,
      isDecommissioning: false,
      nextInterruptionNotice: Number('9223372036854775807'),
      diskInfos: { '/mnt/d1': 'status: HEALTHY' },
      resourceConsumptions: {
        u1: { diskBytesWritten: 4096, subResourceConsumptions: { app1: { diskBytesWritten: 1024 } } },
      },
    };
    expect(validateWorkerApi('GET /api/v1/workers', validWorker).ok).toBe(true);
    expect(parseWorkerApi(jsonResult(validWorker), 'GET /api/v1/workers')).toEqual(validWorker);

    expect(() => parseWorkerApi(jsonResult({ host: '127.0.0.1' }), 'GET /api/v1/workers')).toThrow(MismatchError);
    expect(() =>
      parseWorkerApi(
        jsonResult({ ...validWorker, resourceConsumptions: { u1: { diskBytesWritten: 'bad' } } }),
        'GET /api/v1/workers',
      ),
    ).toThrow(MismatchError);
    expect(() =>
      parseWorkerApi(
        jsonResult({ primaryPartitions: { 'app-1': { '0-0': { mode: 'INVALID' } } } }),
        'GET /api/v1/shuffles/partitions',
      ),
    ).toThrow(MismatchError);

    const validMaster = { groupId: 'group-1', leader: null };
    expect(validateMasterApi('GET /api/v1/masters', validMaster).ok).toBe(true);
    expect(parseMasterApi(jsonResult(validMaster), 'GET /api/v1/masters')).toEqual(validMaster);
    expect(() => parseMasterApi(jsonResult({}), 'GET /api/v1/masters')).toThrow(MismatchError);
  });

  it('distinguishes typed transport, TLS, timeout, and RPC failure errors as MismatchError subclasses', () => {
    const timeout = new TransportTimeoutError('timed out');
    const closed = new ConnectionClosedError('closed');
    const tls = new TlsConnectError('tls alert');
    const rpc = new RpcFailureError('rpc failed', 'SecurityException');

    for (const err of [timeout, closed, tls, rpc]) {
      expect(err).toBeInstanceOf(MismatchError);
      expect(err.exitCode).toBe(1);
    }
    expect(rpc.remoteError).toBe('SecurityException');
    expect(timeout).not.toBeInstanceOf(ConnectionClosedError);
    expect(timeout).not.toBeInstanceOf(TlsConnectError);
    expect(tls).not.toBeInstanceOf(RpcFailureError);
  });
});
