import { describe, expect, it } from 'vitest';
import {
  mergeServiceReadiness,
  OracleServiceError,
  parseServiceReadyLine,
  sanitizeServiceHostEnv,
  selectOracleServices,
  withOracleServices,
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
      { ready: true, env: { JAVA_TOOL_OPTIONS: '-javaagent:/tmp/evil.jar' } },
      { ready: true, env: { BASH_ENV: '/tmp/evil.sh' } },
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

  it('sanitizes host env, preserves docker/windows keys, and rejects case-colliding service env keys', () => {
    const sanitized = sanitizeServiceHostEnv(
      {
        PATH: '/usr/bin',
        HOME: '/home/dev',
        LC_ALL: 'C',
        DOCKER_CONFIG: '/home/dev/.docker',
        DOCKER_CONTEXT: 'desktop-linux',
        DOCKER_TLS_VERIFY: '1',
        DOCKER_CERT_PATH: '/home/dev/.docker/certs',
        WINDIR: 'C:\\Windows',
        SYSTEMDRIVE: 'C:',
        OPENAI_API_KEY: 'secret-token',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
      },
      { RAA_TARGET_PATH: '/target' },
    );
    expect(sanitized.PATH).toBe('/usr/bin');
    expect(sanitized.HOME).toBe('/home/dev');
    expect(sanitized.LC_ALL).toBe('C');
    expect(sanitized.DOCKER_CONFIG).toBe('/home/dev/.docker');
    expect(sanitized.DOCKER_CONTEXT).toBe('desktop-linux');
    expect(sanitized.DOCKER_TLS_VERIFY).toBe('1');
    expect(sanitized.DOCKER_CERT_PATH).toBe('/home/dev/.docker/certs');
    expect(sanitized.WINDIR).toBe('C:\\Windows');
    expect(sanitized.SYSTEMDRIVE).toBe('C:');
    expect(sanitized.RAA_TARGET_PATH).toBe('/target');
    expect(sanitized.OPENAI_API_KEY).toBeUndefined();
    expect(sanitized.AWS_SECRET_ACCESS_KEY).toBeUndefined();

    expect(() => mergeServiceReadiness([
      { name: 'a', ready: { ready: true, env: { ServicePort: '8080' }, ports: [] } },
      { name: 'b', ready: { ready: true, env: { serviceport: '8080' }, ports: [] } },
    ])).toThrow(OracleServiceError);
  });

  it('skips unselected services and enforces network: loopback when confined in withOracleServices', async () => {
    const signal = new AbortController().signal;
    const services = [
      { name: 'api', command: 'nonexistent-service', matchFilters: ['api*'] },
    ];

    const skipped = await withOracleServices(
      services,
      { filter: 'other', cwd: process.cwd(), signal, confinement: 'confined', network: 'none' },
      async cluster => {
        expect(cluster).toBeUndefined();
        return 'skipped';
      },
    );
    expect(skipped).toBe('skipped');

    await expect(
      withOracleServices(
        services,
        { filter: 'api-suite', cwd: process.cwd(), signal, confinement: 'confined', network: 'none' },
        async () => undefined,
      ),
    ).rejects.toThrow(/network: loopback/);
  });
});
