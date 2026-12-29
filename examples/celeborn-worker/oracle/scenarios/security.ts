import { applicationLost, registerApplication, requestSlots } from '../client/master-client.ts';
import {
  ConnectionClosedError,
  MismatchError,
  RpcFailureError,
  TlsConnectError,
  type TlsConnectionOptions,
  TransportTimeoutError,
  connectTls,
  httpRequest,
  openSession,
  parseWorkerApi,
  performSaslDigestMd5,
  probeRawFrameRejection,
} from '../client/session.ts';
import { createShuffleClient, verifyStandardShuffleReads, writeStandardShuffle } from '../client/shuffle-client.ts';
import {
  batchOpenStream,
  commitFiles,
  destroyWorkerSlots,
  fetchChunk,
  mapPartitionHandshake,
  openStream,
  pushData,
  pushMergedData,
  readAllChunks,
  reserveSlots,
  sendOneWayRpc,
  verifyEndpointExists,
} from '../client/worker-client.ts';
import { assert, assertBytesEqual, assertStatus, requireOpenStream, waitFor } from '../harness/assert.ts';
import { createClusterHarness, makePartitionLocation } from '../harness/cluster.ts';
import { getSharedTlsFixtures, sslPropsFor } from '../harness/tls.ts';
import { buildBatch, deterministicPayload } from '../wire/batch.ts';
import { RPC_ENDPOINT, STATUS_CODE, STORAGE_MASK } from '../wire/frame.ts';
import { MessageType, PbApplicationMetaSchema, encodeProto } from '../wire/transport.ts';
import type { Scenario } from './types.ts';

function isExpectedTlsReject(error: unknown): boolean {
  return error instanceof TlsConnectError || error instanceof ConnectionClosedError;
}

async function assertAuthRejected(
  label: string,
  fn: () => Promise<boolean>,
  { allowTimeout = false }: { allowTimeout?: boolean } = {},
): Promise<void> {
  let rejected = false;
  try {
    rejected = await fn();
  } catch (error) {
    if (error instanceof ConnectionClosedError || error instanceof RpcFailureError) {
      rejected = true;
    } else if (error instanceof TransportTimeoutError) {
      if (allowTimeout) {
        rejected = true;
      } else {
        throw new MismatchError(`${label} timed out instead of rejecting deterministically: ${error.message}`);
      }
    } else {
      throw error;
    }
  }
  assert(rejected, `${label} was NOT rejected`);
}

export const SECURITY_SCENARIOS: readonly Scenario[] = [
  {
    id: 'tls-pkcs12-transport',
    suite: 'core',
    dualClient: true,
    tags: ['security', 'tls'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const tls = await getSharedTlsFixtures();
      const validTls13: TlsConnectionOptions = {
        ca: tls.ca,
        cert: tls.clientCert,
        key: tls.clientKey,
        servername: 'localhost',
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        rejectUnauthorized: true,
        expectedFingerprintSha256: tls.serverFingerprint,
      };
      const validTls12: TlsConnectionOptions = { ...validTls13, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' };

      const ssl13 = sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3');
      const tls13Master = await cluster.startMaster();
      await cluster.startWorker({ id: 'worker1', prefix: 'worker1', master: tls13Master, extraProps: ssl13 });
      await cluster.startWorker({ id: 'worker2', prefix: 'worker2', master: tls13Master, extraProps: ssl13 });

      await using client13 = await createShuffleClient(ctx, {
        masters: tls13Master,
        codec: 'LZ4',
        replicate: true,
        tls: validTls13,
        sslProps: sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3', ['data', 'push', 'fetch', 'replicate']),
      });
      const written13 = await writeStandardShuffle(client13, { shuffleId: 11, tagPrefix: 'tls13' });
      await verifyStandardShuffleReads(client13, written13, { checkSubRange: true });
      await client13.cleanupShuffle(written13.shuffleId);

      const ssl12 = sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.2');
      const tls12Master = await cluster.startMaster();
      await cluster.startWorker({ id: 'worker-tls12', prefix: 'worker', master: tls12Master, extraProps: ssl12 });
      await using client12 = await createShuffleClient(ctx, {
        masters: tls12Master,
        codec: 'LZ4',
        tls: validTls12,
        sslProps: sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.2', ['data', 'push', 'fetch', 'replicate']),
      });
      const written12 = await writeStandardShuffle(client12, { shuffleId: 112, tagPrefix: 'tls12' });
      await verifyStandardShuffleReads(client12, written12, { checkSubRange: true });
      await client12.cleanupShuffle(written12.shuffleId);

      const fullSsl13 = sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3', ['rpc', 'push', 'fetch', 'replicate']);
      const tlsMaster = await cluster.startMaster({
        extraProps: sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3', ['rpc']),
      });
      await cluster.startWorker({ id: 'worker-rpc-tls', prefix: 'worker', master: tlsMaster, extraProps: fullSsl13 });
      await using rpcClient = await createShuffleClient(ctx, {
        masters: tlsMaster,
        codec: 'LZ4',
        tls: validTls13,
        rpcTls: validTls13,
        sslProps: sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3', ['rpc', 'data', 'push', 'fetch', 'replicate']),
      });
      const writtenRpc = await writeStandardShuffle(rpcClient, { shuffleId: 113, tagPrefix: 'tls-rpc' });
      await verifyStandardShuffleReads(rpcClient, writtenRpc, { checkSubRange: true });
      await rpcClient.cleanupShuffle(writtenRpc.shuffleId);

      return `[${ctx.clientKind}] PKCS#12 mTLS TLSv1.3 replicated, TLSv1.2, and full RPC+data TLSv1.3 verified`;
    },
  },
  {
    id: 'tls-negative-rejection',
    suite: 'core',
    tags: ['security', 'tls'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const tls = await getSharedTlsFixtures();
      const tlsMaster = await cluster.startMaster({
        extraProps: sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3', ['rpc']),
      });
      const worker = await cluster.startWorker({
        id: 'worker-rpc-tls',
        prefix: 'worker',
        master: tlsMaster,
        extraProps: sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3', ['rpc', 'push', 'fetch', 'replicate']),
      });

      const validTls: TlsConnectionOptions = {
        ca: tls.ca,
        cert: tls.clientCert,
        key: tls.clientKey,
        servername: 'localhost',
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        rejectUnauthorized: true,
        expectedFingerprintSha256: tls.serverFingerprint,
      };
      const untrustedTls: TlsConnectionOptions = {
        ca: tls.ca,
        cert: tls.untrustedCert,
        key: tls.untrustedKey,
        servername: 'localhost',
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        rejectUnauthorized: true,
      };
      const tls12DowngradeOpts: TlsConnectionOptions = { ...validTls, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' };

      for (const role of ['push', 'fetch', 'replicate', 'rpc'] as const) {
        assert(
          await probeRawFrameRejection(worker.ports[role], Buffer.from([0, 0, 0, 12, 3, 0, 0, 0, 0]), 3000),
          `TLS-enabled ${role} listener did not reject plaintext traffic`,
        );
        let downgradeRejected = false;
        try {
          const bad = await connectTls(worker.ports[role], tls12DowngradeOpts, 5000);
          using _session = bad.session;
        } catch (error) {
          if (isExpectedTlsReject(error)) downgradeRejected = true;
          else throw error;
        }
        assert(downgradeRejected, `TLS 1.3-only ${role} listener did not reject TLS 1.2 downgrade`);

        let untrustedRejected = false;
        try {
          const badConn = await connectTls(worker.ports[role], untrustedTls, 5000);
          using badSession = badConn.session;
          if (role === 'push' || role === 'replicate') {
            await pushData(
              badSession,
              { mode: role === 'replicate' ? 1 : 0, shuffleKey: 'untrusted-0', partitionUniqueId: '0-0', body: Buffer.alloc(16) },
              3000,
            );
          } else if (role === 'fetch') {
            await openStream(badSession, { shuffleKey: 'untrusted-0', fileName: '0-0-0' }, 3000);
          } else {
            await verifyEndpointExists(worker.ports.rpc, RPC_ENDPOINT.WORKER, { tls: untrustedTls, timeoutMs: 3000 });
          }
        } catch (error) {
          if (isExpectedTlsReject(error)) untrustedRejected = true;
          else throw error;
        }
        assert(untrustedRejected, `mTLS ${role} listener did not reject untrusted client certificate`);
      }

      {
        const repTls = await connectTls(worker.ports.replicate, validTls, ctx.timeoutMs);
        using _repSession = repTls.session;
        assert(repTls.protocol === 'TLSv1.3', `Expected TLSv1.3 on replicate port, got ${repTls.protocol}`);
      }
      assert(
        await verifyEndpointExists(worker.ports.rpc, RPC_ENDPOINT.WORKER, { tls: validTls, timeoutMs: ctx.timeoutMs }),
        'TLS-enabled rpc listener did not confirm WorkerEndpoint existence over TLSv1.3',
      );
      return 'TLSv1.3 plaintext, untrusted client cert, and TLSv1.2 downgrade rejection across push/fetch/replicate/rpc verified';
    },
  },
  {
    id: 'sasl-digest-md5-enforcement',
    suite: 'core',
    dualClient: true,
    tags: ['security', 'sasl'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster({
        internalPort: true,
        extraProps: { 'celeborn.auth.enabled': 'true' },
      });
      await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        master,
        includeInternal: true,
        extraProps: { 'celeborn.auth.enabled': 'true' },
      });

      await using client = await createShuffleClient(ctx, {
        masters: master,
        codec: 'LZ4',
        authEnabled: true,
      });
      const written = await writeStandardShuffle(client, { shuffleId: 12, tagPrefix: 'sasl' });
      await verifyStandardShuffleReads(client, written, { checkSubRange: true });
      await client.cleanupShuffle(written.shuffleId);
      return `[${ctx.clientKind}] SASL DIGEST-MD5 authenticated push/merge/commit/read verified`;
    },
  },
  {
    id: 'sasl-authz-negative-enforcement',
    suite: 'core',
    tags: ['security', 'sasl'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const master = await cluster.startMaster({
        internalPort: true,
        extraProps: { 'celeborn.auth.enabled': 'true' },
      });
      const appId = 'oracle-sasl-app';
      const secret = 'oracle-sasl-secret-key';
      const appPush = 'oracle-sasl-pushed-app';
      const secretPush = 'oracle-sasl-pushed-secret';

      const worker = await cluster.startWorker({
        id: 'worker',
        prefix: 'worker',
        master,
        includeInternal: true,
        extraProps: {
          'celeborn.auth.enabled': 'true',
          'celeborn.worker.heartbeat.timeout': '2000',
        },
      });
      assert(worker.ports.internal !== undefined, 'Worker internal port is required for SASL ApplicationMeta push');

      const shuffleId = 12;
      const shuffleKey = `${appId}-${shuffleId}`;
      {
        using authSession = await registerApplication(master.ports.rpc, { appId, secret }, ctx.timeoutMs);
        const slotResp = await requestSlots(
          master.ports.rpc,
          { applicationId: appId, shuffleId, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
          { session: authSession, timeoutMs: ctx.timeoutMs },
        );
        assertStatus(slotResp.status, STATUS_CODE.SUCCESS, 'Master authenticated RequestSlots');
      }

      await sendOneWayRpc(
        worker.ports.internal,
        MessageType.APPLICATION_META,
        encodeProto(PbApplicationMetaSchema, { appId: appPush, secret: secretPush }),
        { endpoint: RPC_ENDPOINT.WORKER_INTERNAL, timeoutMs: ctx.timeoutMs },
      );

      const sasl = { appId, secret };
      await waitFor(
        async () => {
          const res = await reserveSlots(
            worker.ports.rpc,
            { applicationId: appId, shuffleId, primaryLocations: [makePartitionLocation(worker)] },
            { sasl, timeoutMs: ctx.timeoutMs },
          );
          assertStatus(res.status, STATUS_CODE.SUCCESS, 'ReserveSlots(SASL)');
          return true;
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 100, description: `Worker authenticating ${appId} after Master ApplicationMeta registration` },
      );

      await assertAuthRejected(`Cross-app ReserveSlots (${appId} -> ${appPush})`, async () => {
        const crossRes = await reserveSlots(
          worker.ports.rpc,
          { applicationId: appPush, shuffleId: 99, primaryLocations: [makePartitionLocation(worker)] },
          { sasl, timeoutMs: 5000 },
        );
        return crossRes.status !== STATUS_CODE.SUCCESS;
      });

      await assertAuthRejected('Unauthenticated ReserveSlots', async () => {
        const res = await reserveSlots(
          worker.ports.rpc,
          { applicationId: appId, shuffleId: 98, primaryLocations: [makePartitionLocation(worker)] },
          { timeoutMs: 5000 },
        );
        return res.status !== STATUS_CODE.SUCCESS;
      });

      await assertAuthRejected('Unauthenticated OpenStream', async () => {
        using unauthFetch = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        return !(await openStream(unauthFetch, { shuffleKey, fileName: '0-0-0' }, 5000)).ok;
      });

      await assertAuthRejected('Unauthenticated BatchOpenStream', async () => {
        using unauthBatchFetch = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const entries = await batchOpenStream(unauthBatchFetch, { shuffleKey, items: [{ fileName: '0-0-0' }] }, 5000);
        return entries.every(entry => entry.status !== STATUS_CODE.SUCCESS);
      });

      await assertAuthRejected('Unauthenticated PbChunkFetchRequest', async () => {
        using unauthChunkFetch = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        return !(await fetchChunk(unauthChunkFetch, { streamId: 1n, chunkIndex: 0, usePb: true }, 5000)).ok;
      });

      await assertAuthRejected('Unauthenticated push-port RPC', async () => {
        using unauthPushRpc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        await mapPartitionHandshake(
          unauthPushRpc,
          { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 1 },
          5000,
        );
        return false;
      });

      const unauthMarker = Buffer.from('unauth-must-not-persist');
      await assertAuthRejected(
        'Unauthenticated PushData',
        async () => {
          using unauthPush = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
          const res = await pushData(unauthPush, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 99, unauthMarker) }, 1500);
          return res.status !== STATUS_CODE.SUCCESS;
        },
        { allowTimeout: true },
      );

      {
        using badSasl = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        assert(!(await performSaslDigestMd5(badSasl, appId, `${secret}-wrong`, 5000)).ok, 'SASL accepted wrong secret on push port');
      }

      const batch = buildBatch(0, 0, 0, deterministicPayload('sasl-payload', 4096));
      {
        using pc = await openSession(worker.ports.push, { sasl, timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(SASL)');
      }
      assertStatus((await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 }, { sasl, timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'CommitFiles(SASL)');
      {
        using fc = await openSession(worker.ports.fetch, { sasl, timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs), 'OpenStream(SASL) failed');
        const fetched = await readAllChunks(fc, opened, ctx.timeoutMs);
        assertBytesEqual(batch, fetched, 'SASL fetched bytes');
        assert(!fetched.includes(unauthMarker), 'Unauthenticated PushData payload leaked into committed partition');
      }

      const saslPush = { appId: appPush, secret: secretPush };
      await waitFor(
        async () => {
          const res = await reserveSlots(
            worker.ports.rpc,
            { applicationId: appPush, shuffleId: 120, primaryLocations: [makePartitionLocation(worker)] },
            { sasl: saslPush, timeoutMs: ctx.timeoutMs },
          );
          assertStatus(res.status, STATUS_CODE.SUCCESS, 'ReserveSlots(proactively pushed ApplicationMeta)');
          return true;
        },
        { timeoutMs: 3000, intervalMs: 50, description: 'Proactively pushed ApplicationMeta on WorkerInternalEndpoint' },
      );

      const appOther = 'oracle-sasl-other-app';
      const secretOther = 'oracle-sasl-other-secret';
      const otherShuffleId = 121;
      const otherShuffleKey = `${appOther}-${otherShuffleId}`;
      {
        using otherAuthSession = await registerApplication(master.ports.rpc, { appId: appOther, secret: secretOther }, ctx.timeoutMs);
        const otherSlots = await requestSlots(
          master.ports.rpc,
          { applicationId: appOther, shuffleId: otherShuffleId, partitionIdList: [0], availableStorageTypes: STORAGE_MASK.LOCAL_DISK },
          { session: otherAuthSession, timeoutMs: ctx.timeoutMs },
        );
        assertStatus(otherSlots.status, STATUS_CODE.SUCCESS, 'Master authenticated RequestSlots(other app)');
      }

      const saslOther = { appId: appOther, secret: secretOther };
      await waitFor(
        async () => {
          const res = await reserveSlots(
            worker.ports.rpc,
            { applicationId: appOther, shuffleId: otherShuffleId, primaryLocations: [makePartitionLocation(worker)] },
            { sasl: saslOther, timeoutMs: ctx.timeoutMs },
          );
          assertStatus(res.status, STATUS_CODE.SUCCESS, 'ReserveSlots(other app)');
          return true;
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 100, description: `Worker authenticating ${appOther}` },
      );

      const crossAppMarker = Buffer.from('cross-app-must-not-persist');
      const crossAppMergedMarker = Buffer.from('cross-app-merged-must-not-persist');
      await assertAuthRejected(
        `Cross-app PushData (${appId} -> active slot ${otherShuffleKey})`,
        async () => {
          using crossPc = await openSession(worker.ports.push, { sasl, timeoutMs: ctx.timeoutMs });
          const res = await pushData(
            crossPc,
            { shuffleKey: otherShuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 77, crossAppMarker) },
            1500,
          );
          return res.status !== STATUS_CODE.SUCCESS && res.status !== STATUS_CODE.MAP_ENDED;
        },
        { allowTimeout: true },
      );

      await assertAuthRejected(
        `Cross-app PushMergedData (${appId} -> active slot ${otherShuffleKey})`,
        async () => {
          using crossMergedPc = await openSession(worker.ports.push, { sasl, timeoutMs: ctx.timeoutMs });
          const mergedBatch = buildBatch(0, 0, 78, crossAppMergedMarker);
          const res = await pushMergedData(
            crossMergedPc,
            { shuffleKey: otherShuffleKey, partitionUniqueIds: ['0-0'], batchOffsets: [0], body: mergedBatch },
            1500,
          );
          return res.status !== STATUS_CODE.SUCCESS && res.status !== STATUS_CODE.MAP_ENDED;
        },
        { allowTimeout: true },
      );

      const otherAppBatch = buildBatch(0, 0, 0, deterministicPayload('sasl-other-app-payload', 2048));
      {
        using validOtherPc = await openSession(worker.ports.push, { sasl: saslOther, timeoutMs: ctx.timeoutMs });
        assertStatus(
          (await pushData(validOtherPc, { shuffleKey: otherShuffleKey, partitionUniqueId: '0-0', body: otherAppBatch }, ctx.timeoutMs)).status,
          STATUS_CODE.SUCCESS,
          'PushData(other app)',
        );
      }
      assertStatus(
        (await commitFiles(worker.ports.rpc, { applicationId: appOther, shuffleId: otherShuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 }, { sasl: saslOther, timeoutMs: ctx.timeoutMs })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(other app)',
      );
      {
        using validOtherFc = await openSession(worker.ports.fetch, { sasl: saslOther, timeoutMs: ctx.timeoutMs });
        const openedOther = requireOpenStream(
          await openStream(validOtherFc, { shuffleKey: otherShuffleKey, fileName: '0-0-0' }, ctx.timeoutMs),
          'OpenStream(other app) failed',
        );
        const fetchedOther = await readAllChunks(validOtherFc, openedOther, ctx.timeoutMs);
        assertBytesEqual(otherAppBatch, fetchedOther, 'other app fetched bytes');
        assert(!fetchedOther.includes(crossAppMarker), 'Cross-app PushData payload leaked into active partition');
        assert(!fetchedOther.includes(crossAppMergedMarker), 'Cross-app PushMergedData payload leaked into active partition');
      }

      await assertAuthRejected(`Cross-app CommitFiles (${appOther} -> ${appId})`, async () => {
        const res = await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 2 }, { sasl: saslOther, timeoutMs: 5000 });
        return res.status !== STATUS_CODE.SUCCESS;
      });

      await assertAuthRejected(`Cross-app OpenStream (${appOther} -> ${appId})`, async () => {
        using crossFc = await openSession(worker.ports.fetch, { sasl: saslOther, timeoutMs: ctx.timeoutMs });
        return !(await openStream(crossFc, { shuffleKey, fileName: '0-0-0' }, 5000)).ok;
      });

      await assertAuthRejected(`Cross-app BatchOpenStream (${appOther} -> ${appId})`, async () => {
        using crossBatchFc = await openSession(worker.ports.fetch, { sasl: saslOther, timeoutMs: ctx.timeoutMs });
        const entries = await batchOpenStream(crossBatchFc, { shuffleKey, items: [{ fileName: '0-0-0' }] }, 5000);
        return entries.every(entry => entry.status !== STATUS_CODE.SUCCESS);
      });

      await assertAuthRejected(`Cross-app DestroyWorkerSlots (${appOther} -> ${appId})`, async () => {
        const res = await destroyWorkerSlots(
          worker.ports.rpc,
          { shuffleKey, primaryLocations: ['0-0'] },
          { sasl: saslOther, timeoutMs: 5000 },
        );
        return res.status !== STATUS_CODE.SUCCESS;
      });

      assertStatus(
        (await applicationLost(master.ports.rpc, { appId }, { sasl, timeoutMs: ctx.timeoutMs })).status,
        STATUS_CODE.SUCCESS,
        'Master ApplicationLost(SASL credential revocation)',
      );
      await waitFor(
        async () => {
          using probe = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
          const auth = await performSaslDigestMd5(probe, appId, secret, 3000);
          return !auth.ok;
        },
        {
          timeoutMs: Math.min(ctx.timeoutMs, 15000),
          intervalMs: 250,
          description: `Worker revoking SASL credentials for expired app ${appId} via expiredApplicationIds`,
        },
      );
      return 'SASL WorkerInternalEndpoint proactive ApplicationMeta, unauth/wrong-secret rejection, cross-app authZ (Reserve/Push/PushMerged/Commit/Open/BatchOpen/Destroy), and ApplicationLost secret revocation verified';
    },
  },
  {
    id: 'security-tls-plus-sasl-combined',
    suite: 'core',
    dualClient: true,
    tags: ['security', 'tls', 'sasl', 'cli'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const tls = await getSharedTlsFixtures();
      const master = await cluster.startMaster({
        internalPort: true,
        extraProps: {
          ...sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3', ['rpc']),
          'celeborn.auth.enabled': 'true',
        },
      });
      const combinedProps = {
        ...sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3', ['rpc', 'push', 'fetch', 'replicate']),
        'celeborn.auth.enabled': 'true',
      };
      const w1 = await cluster.startWorker({
        id: 'worker1',
        prefix: 'worker1',
        master,
        includeInternal: true,
        cliArgs: ({ confPath, ports }) => [
          '-h',
          '127.0.0.1',
          '-p',
          String(ports.rpc),
          '--internal-port',
          String(ports.internal),
          '--properties-file',
          confPath,
        ],
        extraProps: {
          ...combinedProps,
          'celeborn.worker.internal.port': '0',
        },
      });
      await cluster.startWorker({ id: 'worker2', prefix: 'worker2', master, includeInternal: true, extraProps: combinedProps });
      assert(w1.ports.internal !== undefined, 'Expected allocated internal port for worker1');
      const w1Info = parseWorkerApi(
        await httpRequest(w1.ports.http, { path: '/api/v1/workers' }, ctx.timeoutMs),
        'GET /api/v1/workers',
        'GET /api/v1/workers (--internal-port override)',
      );
      assert(
        w1Info.internalPort === w1.ports.internal,
        `Expected --internal-port CLI override ${w1.ports.internal}, got ${w1Info.internalPort}`,
      );

      const validTls: TlsConnectionOptions = {
        ca: tls.ca,
        cert: tls.clientCert,
        key: tls.clientKey,
        servername: 'localhost',
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        rejectUnauthorized: true,
        expectedFingerprintSha256: tls.serverFingerprint,
      };
      await using client = await createShuffleClient(ctx, {
        masters: master,
        codec: 'LZ4',
        replicate: true,
        authEnabled: true,
        tls: validTls,
        rpcTls: validTls,
        sslProps: sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3', ['rpc', 'data', 'push', 'fetch', 'replicate']),
      });
      const written = await writeStandardShuffle(client, { shuffleId: 34, tagPrefix: 'tls-sasl' });
      const shuffleKey = `${client.appId}-${written.shuffleId}`;

      await assertAuthRejected('Unauthenticated TLS push-port RPC', async () => {
        using unauthTlsPush = await openSession(w1.ports.push, { tls: validTls, timeoutMs: ctx.timeoutMs });
        await mapPartitionHandshake(
          unauthTlsPush,
          { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 1 },
          5000,
        );
        return false;
      });

      await assertAuthRejected('Unauthenticated TLS OpenStream', async () => {
        using unauthTlsFetch = await openSession(w1.ports.fetch, { tls: validTls, timeoutMs: ctx.timeoutMs });
        return !(await openStream(unauthTlsFetch, { shuffleKey, fileName: '0-0-0' }, 5000)).ok;
      });

      await verifyStandardShuffleReads(client, written, { checkSubRange: true });
      await client.cleanupShuffle(written.shuffleId);
      return `[${ctx.clientKind}] combined RPC+data TLSv1.3 mTLS, --internal-port CLI override, SASL DIGEST-MD5 enforcement, and replicated push/merge/commit/read verified`;
    },
  },
];
