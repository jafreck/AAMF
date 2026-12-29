import { httpRequest, openSession, parseWorkerApi } from '../client/session.ts';
import { commitFiles, openStream, pushData, readAllChunks, reserveSlots } from '../client/worker-client.ts';
import { assert, assertStatus, requireOpenStream } from '../harness/assert.ts';
import { createClusterHarness, makePartitionLocation } from '../harness/cluster.ts';
import { buildBatch, deterministicPayload, parsePrometheusMetrics } from '../wire/batch.ts';
import { STATUS_CODE } from '../wire/frame.ts';
import type { Scenario } from './types.ts';

export const OBSERVABILITY_SCENARIOS: readonly Scenario[] = [
  {
    id: 'rest-v1-legacy-and-metrics',
    suite: 'core',
    tags: ['observability', 'http', 'metrics'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        extraProps: {
          'celeborn.metrics.enabled': 'true',
          'celeborn.metrics.conf.*.sink.prometheusServlet.class':
            'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
        },
      });

      const appId = 'oracle-rest-metrics';
      const shuffleId = 13;
      const shuffleKey = `${appId}-${shuffleId}`;
      assertStatus((await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [makePartitionLocation(worker)] })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(REST)');
      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 0, deterministicPayload('rest-data', 4096)) }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(REST)');
      }

      const parts = parseWorkerApi(
        await httpRequest(worker.ports.http, { path: '/api/v1/shuffles/partitions' }, ctx.timeoutMs),
        'GET /api/v1/shuffles/partitions',
      );
      const activePart = parts.primaryPartitions?.[shuffleKey]?.['0-0'];
      assert(
        activePart !== undefined &&
          activePart.idEpoch === '0-0' &&
          (activePart.hostAndPorts ?? '').includes(String(worker.ports.rpc)) &&
          activePart.mode === 'PRIMARY',
        `GET /api/v1/shuffles/partitions missing active partition 0-0 for ${shuffleKey}`,
      );

      const activeProm = await httpRequest(worker.ports.http, { path: '/metrics/prometheus' }, ctx.timeoutMs);
      assert(activeProm.status === 200, `GET /metrics/prometheus (active) failed: ${activeProm.status}`);
      const activeMetrics = new Map<string, number>();
      for (const sample of parsePrometheusMetrics(activeProm.body)) {
        if (typeof sample.value === 'number') {
          activeMetrics.set(sample.name, (activeMetrics.get(sample.name) ?? 0) + sample.value);
        }
      }
      for (const gauge of ['metrics_RegisteredShuffleCount_Value', 'metrics_ActiveShuffleFileCount_Value']) {
        const val = activeMetrics.get(gauge);
        assert(val !== undefined && val >= 1, `Prometheus gauge ${gauge} expected >= 1 while active, got ${val}`);
      }

      assertStatus((await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status, STATUS_CODE.SUCCESS, 'CommitFiles(REST)');
      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs), 'OpenStream(REST) failed');
        await readAllChunks(fc, opened, ctx.timeoutMs);
      }

      const info = parseWorkerApi(
        await httpRequest(worker.ports.http, { path: '/api/v1/workers' }, ctx.timeoutMs),
        'GET /api/v1/workers',
      );
      assert(info.rpcPort === worker.ports.rpc, `GET /api/v1/workers rpcPort mismatch: ${info.rpcPort} != ${worker.ports.rpc}`);
      assert(info.pushPort === worker.ports.push, 'GET /api/v1/workers pushPort mismatch');
      assert(info.fetchPort === worker.ports.fetch, 'GET /api/v1/workers fetchPort mismatch');
      assert(info.replicatePort === worker.ports.replicate, 'GET /api/v1/workers replicatePort mismatch');
      assert(info.isRegistered && !info.isShutdown && !info.isDecommissioning, 'GET /api/v1/workers status flags mismatch');
      assert(Object.keys(info.diskInfos ?? {}).length >= 1, 'GET /api/v1/workers diskInfos must be non-empty');

      const conf = parseWorkerApi(await httpRequest(worker.ports.http, { path: '/api/v1/conf' }, ctx.timeoutMs), 'GET /api/v1/conf');
      assert((conf.configs ?? []).length >= 1, 'GET /api/v1/conf must return at least one config entry');
      const v1DynConf = await httpRequest(worker.ports.http, { path: '/api/v1/conf/dynamic' }, ctx.timeoutMs);
      assert(v1DynConf.status === 503 || v1DynConf.status === 200, `GET /api/v1/conf/dynamic unexpected status ${v1DynConf.status}`);
      if (v1DynConf.status === 200) {
        parseWorkerApi(v1DynConf, 'GET /api/v1/conf/dynamic');
      }
      const v1DynUpsert = await httpRequest(
        worker.ports.http,
        {
          method: 'POST',
          path: '/api/v1/conf/dynamic/upsert',
          body: JSON.stringify({ level: 'SYSTEM', configs: { 'celeborn.oracle.test.key': '1' } }),
          contentType: 'application/json',
        },
        ctx.timeoutMs,
      );
      assert(
        v1DynUpsert.status === v1DynConf.status,
        `POST /api/v1/conf/dynamic/upsert status ${v1DynUpsert.status} inconsistent with GET /api/v1/conf/dynamic (${v1DynConf.status})`,
      );
      if (v1DynUpsert.status === 200) {
        parseWorkerApi(v1DynUpsert, 'POST /api/v1/conf/dynamic/upsert');
      }
      const v1DynDelete = await httpRequest(
        worker.ports.http,
        {
          method: 'POST',
          path: '/api/v1/conf/dynamic/delete',
          body: JSON.stringify({ level: 'SYSTEM', configs: ['celeborn.oracle.test.key'] }),
          contentType: 'application/json',
        },
        ctx.timeoutMs,
      );
      assert(
        v1DynDelete.status === v1DynConf.status,
        `POST /api/v1/conf/dynamic/delete status ${v1DynDelete.status} inconsistent with GET /api/v1/conf/dynamic (${v1DynConf.status})`,
      );
      if (v1DynDelete.status === 200) {
        parseWorkerApi(v1DynDelete, 'POST /api/v1/conf/dynamic/delete');
      }
      parseWorkerApi(await httpRequest(worker.ports.http, { path: '/api/v1/container_info' }, ctx.timeoutMs), 'GET /api/v1/container_info');
      parseWorkerApi(await httpRequest(worker.ports.http, { path: '/api/v1/loggers' }, ctx.timeoutMs), 'GET /api/v1/loggers');
      const setLogger = parseWorkerApi(
        await httpRequest(
          worker.ports.http,
          {
            method: 'POST',
            path: '/api/v1/loggers',
            body: JSON.stringify({ name: 'org.apache.celeborn.oracle.test', level: 'DEBUG' }),
            contentType: 'application/json',
          },
          ctx.timeoutMs,
        ),
        'POST /api/v1/loggers',
      );
      assert(setLogger.success, 'POST /api/v1/loggers returned success=false');
      const updatedLogger = parseWorkerApi(
        await httpRequest(worker.ports.http, { path: '/api/v1/loggers?name=org.apache.celeborn.oracle.test' }, ctx.timeoutMs),
        'GET /api/v1/loggers',
      );
      assert(
        (updatedLogger.loggers ?? []).some(
          entry => entry.name === 'org.apache.celeborn.oracle.test' && (entry.level ?? '').toUpperCase() === 'DEBUG',
        ),
        `GET /api/v1/loggers?name=org.apache.celeborn.oracle.test did not reflect updated DEBUG level: ${JSON.stringify(updatedLogger)}`,
      );

      const shuffles = parseWorkerApi(await httpRequest(worker.ports.http, { path: '/api/v1/shuffles' }, ctx.timeoutMs), 'GET /api/v1/shuffles');
      assert((shuffles.shuffleIds ?? []).includes(shuffleKey), `GET /api/v1/shuffles missing ${shuffleKey}`);
      const apps = parseWorkerApi(await httpRequest(worker.ports.http, { path: '/api/v1/applications' }, ctx.timeoutMs), 'GET /api/v1/applications');
      assert((apps.applications ?? []).includes(appId), `GET /api/v1/applications missing ${appId}`);
      parseWorkerApi(await httpRequest(worker.ports.http, { path: '/api/v1/workers/unavailable_peers' }, ctx.timeoutMs), 'GET /api/v1/workers/unavailable_peers');
      parseWorkerApi(await httpRequest(worker.ports.http, { path: '/api/v1/thread_dump' }, ctx.timeoutMs), 'GET /api/v1/thread_dump');

      const ping = await httpRequest(worker.ports.http, { path: '/ping' }, ctx.timeoutMs);
      assert(ping.status === 200 && ping.contentType === 'text/plain' && ping.body.toLowerCase().includes('pong'), `GET /ping invalid: ${ping.status} ${ping.body}`);
      const isReg = await httpRequest(worker.ports.http, { path: '/isRegistered' }, ctx.timeoutMs);
      assert(isReg.status === 200 && isReg.body.toLowerCase().includes('true'), `GET /isRegistered invalid: ${isReg.body}`);
      const isDecomm = await httpRequest(worker.ports.http, { path: '/isDecommissioning' }, ctx.timeoutMs);
      assert(isDecomm.status === 200 && isDecomm.body.toLowerCase().includes('false'), `GET /isDecommissioning invalid: ${isDecomm.body}`);
      assert((await httpRequest(worker.ports.http, { path: '/unavailablePeers' }, ctx.timeoutMs)).status === 200, 'GET /unavailablePeers failed');
      const legacyShuffle = await httpRequest(worker.ports.http, { path: '/shuffle' }, ctx.timeoutMs);
      assert(legacyShuffle.status === 200 && legacyShuffle.body.includes(shuffleKey), `GET /shuffle missing ${shuffleKey}`);
      const legacyApps = await httpRequest(worker.ports.http, { path: '/applications' }, ctx.timeoutMs);
      assert(legacyApps.status === 200 && legacyApps.body.includes(appId), `GET /applications missing ${appId}`);
      assert((await httpRequest(worker.ports.http, { path: '/listPartitionLocationInfo' }, ctx.timeoutMs)).status === 200, 'GET /listPartitionLocationInfo failed');

      const prom = await httpRequest(worker.ports.http, { path: '/metrics/prometheus' }, ctx.timeoutMs);
      assert(prom.status === 200, `GET /metrics/prometheus failed: ${prom.status}`);
      const byName = new Map<string, number>();
      for (const sample of parsePrometheusMetrics(prom.body)) {
        if (typeof sample.value === 'number') byName.set(sample.name, (byName.get(sample.name) ?? 0) + sample.value);
      }
      for (const required of [
        'metrics_SlotsAllocated_Count',
        'metrics_WriteDataSuccessCount_Count',
        'metrics_OpenStreamSuccessCount_Count',
        'metrics_FetchLocalChunkSuccessCount_Count',
        'metrics_RegisteredShuffleCount_Value',
        'metrics_ActiveShuffleSize_Value',
      ]) {
        const val = byName.get(required);
        assert(val !== undefined && val >= 1, `Prometheus metric ${required} expected >= 1, got ${val}`);
      }
      for (const zeroExpected of [
        'metrics_WriteDataFailCount_Count',
        'metrics_CommitFilesFailCount_Count',
        'metrics_OpenStreamFailCount_Count',
      ]) {
        const val = byName.get(zeroExpected);
        assert(val !== undefined && val === 0, `Prometheus metric ${zeroExpected} expected 0, got ${val}`);
      }
      return 'OpenAPI /api/v1/* JSON schemas, active partitions, legacy routes, and Prometheus invariants verified';
    },
  },
];
