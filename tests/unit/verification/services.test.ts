import { describe, expect, it } from 'vitest';
import {
  mergeServiceReadiness,
  OracleServiceError,
  parseServiceReadyLine,
} from '../../../src/verification/services.ts';

describe('oracle service readiness parsing and merging', () => {
  it('ignores non-ready log lines and parses valid ready payloads', () => {
    expect(parseServiceReadyLine('hdfs', 'Starting container...')).toBeUndefined();
    expect(parseServiceReadyLine('hdfs', '{"status":"booting"}')).toBeUndefined();
    expect(parseServiceReadyLine('hdfs', '{not valid json')).toBeUndefined();

    expect(parseServiceReadyLine('hdfs', JSON.stringify({
      ready: true,
      env: { RAA_HDFS_URI: 'hdfs://127.0.0.1:8020' },
      ports: [8020, 9870],
    }))).toEqual({
      ready: true,
      env: { RAA_HDFS_URI: 'hdfs://127.0.0.1:8020' },
      ports: [8020, 9870],
    });
  });

  it('rejects malformed ready payloads with typed OracleServiceError', () => {
    let caught: unknown;
    try {
      parseServiceReadyLine('s3', JSON.stringify({ ready: true, ports: [99999] }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OracleServiceError);
    expect((caught as OracleServiceError).code).toBe('SERVICE_INVALID_READY');
  });

  it('merges disjoint service env and deduplicates ports while rejecting conflicting env keys', () => {
    const merged = mergeServiceReadiness([
      { name: 'hdfs', ready: { ready: true, env: { A: '1', SHARED: 'same' }, ports: [8020, 9870] } },
      { name: 's3', ready: { ready: true, env: { B: '2', SHARED: 'same' }, ports: [9870, 3900] } },
    ]);
    expect(merged).toEqual({
      env: { A: '1', B: '2', SHARED: 'same' },
      ports: [8020, 9870, 3900],
    });

    let caught: unknown;
    try {
      mergeServiceReadiness([
        { name: 'a', ready: { ready: true, env: { ENDPOINT: 'http://127.0.0.1:1' }, ports: [] } },
        { name: 'b', ready: { ready: true, env: { ENDPOINT: 'http://127.0.0.1:2' }, ports: [] } },
      ]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OracleServiceError);
    expect((caught as OracleServiceError).code).toBe('SERVICE_CONFLICTING_ENV');
  });
});
