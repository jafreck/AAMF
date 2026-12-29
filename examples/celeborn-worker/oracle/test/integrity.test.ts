import { describe, expect, it } from 'vitest';
import { createOpenApiValidator } from '../client/openapi.ts';
import { type HttpResult, MismatchError } from '../client/session.ts';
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

  it('validates HTTP JSON responses directly from OpenAPI 3 YAML specs including recursive refs and optional nulls', () => {
    const specYaml = `
openapi: 3.0.1
paths:
  /api/v1/workers:
    get:
      responses:
        '200':
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/WorkerInfoResponse'
components:
  schemas:
    WorkerResourceConsumption:
      type: object
      properties:
        diskBytesWritten:
          type: integer
          format: int64
        subResourceConsumptions:
          type: object
          additionalProperties:
            $ref: '#/components/schemas/WorkerResourceConsumption'
    WorkerInfoResponse:
      type: object
      properties:
        host:
          type: string
        rpcPort:
          type: integer
          format: int32
        mode:
          type: string
          enum:
            - PRIMARY
            - REPLICA
        nextInterruptionNotice:
          type: integer
          format: int64
        resourceConsumptions:
          type: object
          additionalProperties:
            $ref: '#/components/schemas/WorkerResourceConsumption'
      required:
        - host
        - rpcPort
`;
    const validator = createOpenApiValidator(specYaml, 'test_worker_rest_v1.yaml');
    const jsonResult = (json: unknown): HttpResult => ({
      status: 200,
      contentType: 'application/json',
      headers: {},
      body: JSON.stringify(json),
      json,
    });

    const valid = {
      host: '127.0.0.1',
      rpcPort: 9097,
      mode: 'PRIMARY',
      nextInterruptionNotice: null,
      resourceConsumptions: {
        u1: { diskBytesWritten: 4096, subResourceConsumptions: { app1: { diskBytesWritten: 1024 } } },
      },
    };
    expect(validator.safeValidate(valid, 'GET', '/api/v1/workers')).toBe(true);
    expect(validator.parseResponse(jsonResult(valid), 'GET', '/api/v1/workers')).toEqual(valid);

    expect(() => validator.parseResponse(jsonResult({ host: '127.0.0.1' }), 'GET', '/api/v1/workers')).toThrow(
      MismatchError,
    );
    expect(() =>
      validator.parseResponse(jsonResult({ host: '127.0.0.1', rpcPort: 9097, mode: 'INVALID' }), 'GET', '/api/v1/workers'),
    ).toThrow(MismatchError);
    expect(() =>
      validator.parseResponse(
        jsonResult({ host: '127.0.0.1', rpcPort: 9097, resourceConsumptions: { u1: { diskBytesWritten: 'bad' } } }),
        'GET',
        '/api/v1/workers',
      ),
    ).toThrow(MismatchError);
  });
});
