import { describe, expect, it } from 'vitest';
import {
  mergeServiceReadiness,
  OracleServiceError,
  parseServiceReadyLine,
  selectOracleServices,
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

  it('rejects malformed ready payloads and reserved env keys with typed OracleServiceError', () => {
    for (const payload of [
      { ready: true, ports: [99999] },
      { ready: true, env: { PATH: '/tmp/evil' } },
      { ready: true, env: { RAA_TARGET_PATH: '/tmp/evil' } },
      { ready: true, env: { LD_PRELOAD: '/tmp/evil.so' } },
      { ready: true, env: { DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib' } },
    ]) {
      let caught: unknown;
      try {
        parseServiceReadyLine('s3', JSON.stringify(payload));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OracleServiceError);
      expect((caught as OracleServiceError).code).toBe('SERVICE_INVALID_READY');
    }
  });

  it('merges disjoint service env and deduplicates ports while rejecting conflicting or reserved env keys', () => {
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

    let reserved: unknown;
    try {
      mergeServiceReadiness([
        { name: 'a', ready: { ready: true, env: { HOME: '/tmp/evil' }, ports: [] } },
      ]);
    } catch (error) {
      reserved = error;
    }
    expect(reserved).toBeInstanceOf(OracleServiceError);
    expect((reserved as OracleServiceError).code).toBe('SERVICE_INVALID_READY');
  });

  it('selects oracle services matching suite/case filters while keeping unfiltered runs inclusive', () => {
    const services = [
      { name: 'hdfs', command: 'node svc hdfs', matchFilters: ['hdfs', 'hdfs-*'] },
      { name: 's3', command: 'node svc s3', matchFilters: ['s3', 's3-*'] },
      { name: 'always', command: 'node svc always' },
    ];
    expect(selectOracleServices(services).map(s => s.name)).toEqual(['hdfs', 's3', 'always']);
    expect(selectOracleServices(services, '').map(s => s.name)).toEqual(['hdfs', 's3', 'always']);
    expect(selectOracleServices(services, 'core').map(s => s.name)).toEqual(['always']);
    expect(selectOracleServices(services, 'reduce-push-commit-fetch-none').map(s => s.name)).toEqual(['always']);
    expect(selectOracleServices(services, 'hdfs').map(s => s.name)).toEqual(['hdfs', 'always']);
    expect(selectOracleServices(services, 'hdfs-reduce-push-commit-read:jvm').map(s => s.name)).toEqual(['hdfs', 'always']);
    expect(selectOracleServices(services, 's3-garage-reduce-and-expiry').map(s => s.name)).toEqual(['s3', 'always']);
  });
});
