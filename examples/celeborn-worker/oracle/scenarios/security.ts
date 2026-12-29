import { registerApplication, requestSlots } from '../client/master-client.ts';
import {
  MismatchError,
  type TlsConnectionOptions,
  connectTls,
  openSession,
  performSaslDigestMd5,
  probeRawFrameRejection,
} from '../client/session.ts';
import {
  commitFiles,
  mapPartitionHandshake,
  openStream,
  pushData,
  readAllChunks,
  reserveSlots,
  sendOneWayRpc,
  verifyEndpointExists,
} from '../client/worker-client.ts';
import { assert, assertBytesEqual, assertStatus, errorMessage, requireOpenStream, waitFor } from '../harness/assert.ts';
import { createClusterHarness, makePartitionLocation } from '../harness/cluster.ts';
import { getSharedTlsFixtures, sslPropsFor } from '../harness/tls.ts';
import { buildBatch, deterministicPayload } from '../wire/batch.ts';
import { RPC_ENDPOINT, STATUS_CODE, STORAGE_MASK } from '../wire/frame.ts';
import { MessageType, PbApplicationMetaSchema, encodeProto } from '../wire/transport.ts';
import type { Scenario } from './types.ts';

function isExpectedTlsReject(error: unknown): boolean {
  const msg = errorMessage(error);
  return !/timed out/i.test(msg)
    && /TLS connect failed|certificate|alert|handshake|protocol|version|Connection closed|ECONNRESET|EPIPE|socket hang up/i.test(msg);
}

function assertDeterministicAuthReject(error: unknown, label: string): void {
  const msg = errorMessage(error);
  if (/timed out/i.test(msg)) {
    throw new MismatchError(`${label} timed out instead of rejecting deterministically: ${msg}`);
  }
  if (!/Connection closed|Authentication|SASL|authorized|Access denied|SecurityException|RpcFailure|ECONNRESET|EPIPE|failed/i.test(msg)) {
    throw error;
  }
}

export const SECURITY_SCENARIOS: readonly Scenario[] = [
  {
    id: 'tls-pkcs12-transport',
    suite: 'core',
    tags: ['security', 'tls'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const tls = await getSharedTlsFixtures();
      const ssl13 = sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3');
      const worker = await cluster.startWorker({ id: 'worker1', prefix: 'worker1', extraProps: ssl13 });
      const worker2 = await cluster.startWorker({ id: 'worker2', prefix: 'worker2', extraProps: ssl13 });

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

      assert(
        await probeRawFrameRejection(worker.ports.push, Buffer.from([0, 0, 0, 12, 3, 0, 0, 0, 0]), 3000),
        'TLS-enabled push listener did not reject plaintext traffic',
      );

      const untrustedTls: TlsConnectionOptions = {
        ca: tls.ca,
        cert: tls.untrustedCert,
        key: tls.untrustedKey,
        servername: 'localhost',
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        rejectUnauthorized: true,
      };
      let untrustedRejected = false;
      try {
        const badConn = await connectTls(worker.ports.push, untrustedTls, 5000);
        using badSession = badConn.session;
        await pushData(badSession, { shuffleKey: 'untrusted-0', partitionUniqueId: '0-0', body: Buffer.alloc(16) }, 3000);
      } catch (error) {
        if (isExpectedTlsReject(error)) untrustedRejected = true;
        else throw error;
      }
      assert(untrustedRejected, 'mTLS push listener did not reject untrusted client certificate');

      const tls12DowngradeOpts: TlsConnectionOptions = {
        ...validTls,
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
      };
      let downgradeRejected = false;
      try {
        const downgradeConn = await connectTls(worker.ports.push, tls12DowngradeOpts, 5000);
        using _downgradeSession = downgradeConn.session;
      } catch (error) {
        if (isExpectedTlsReject(error)) downgradeRejected = true;
        else throw error;
      }
      assert(downgradeRejected, 'TLS 1.3-only push listener did not reject TLS 1.2 version downgrade');

      {
        const repTls = await connectTls(worker.ports.replicate, validTls, ctx.timeoutMs);
        using _repSession = repTls.session;
        assert(repTls.protocol === 'TLSv1.3', `Expected TLSv1.3 on replicate port, got ${repTls.protocol}`);
      }

      const appId = 'oracle-tls';
      const shuffleId = 11;
      const shuffleKey = `${appId}-${shuffleId}`;
      const replicaLoc = makePartitionLocation(worker2, { id: 0, mode: 1 });
      const primaryLoc = makePartitionLocation(worker, { id: 0, mode: 0, peer: replicaLoc });
      assertStatus((await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [primaryLoc] }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(TLS worker1)');
      assertStatus((await reserveSlots(worker2.ports.rpc, { applicationId: appId, shuffleId, replicaLocations: [replicaLoc] }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(TLS worker2)');

      const batch = buildBatch(0, 0, 0, deterministicPayload('tls-secret-payload', 8192));
      {
        using pc = await openSession(worker.ports.push, { tls: validTls, timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(TLS replicated)');
      }

      assertStatus((await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'CommitFiles(TLS worker1)');
      assertStatus((await commitFiles(worker2.ports.rpc, { applicationId: appId, shuffleId, replicaIds: ['0-0'], mapAttempts: [0], epoch: 1 }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'CommitFiles(TLS worker2)');

      for (const [label, targetWorker, fileName] of [
        ['worker1 primary', worker, '0-0-0'],
        ['worker2 replica', worker2, '0-0-1'],
      ] as const) {
        using fc = await openSession(targetWorker.ports.fetch, { tls: validTls, timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc, { shuffleKey, fileName }, ctx.timeoutMs), `OpenStream(TLS ${label}) failed`);
        assertBytesEqual(batch, await readAllChunks(fc, opened, ctx.timeoutMs), `TLS ${label} fetched bytes`);
      }

      const worker12 = await cluster.startWorker({
        id: 'worker-tls12',
        prefix: 'worker',
        extraProps: sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.2'),
      });
      const tls12Opts: TlsConnectionOptions = { ...validTls, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' };
      const tls12Conn = await connectTls(worker12.ports.push, tls12Opts, ctx.timeoutMs);
      using tls12Session = tls12Conn.session;
      assert(tls12Conn.protocol === 'TLSv1.2', `Expected TLSv1.2 on push port, got ${tls12Conn.protocol}`);

      const shuffle12Key = `${appId}-112`;
      assertStatus((await reserveSlots(worker12.ports.rpc, { applicationId: appId, shuffleId: 112, primaryLocations: [makePartitionLocation(worker12)] }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'ReserveSlots(TLSv1.2)');
      const batch12 = buildBatch(0, 0, 0, deterministicPayload('tls12-payload', 4096));
      assertStatus((await pushData(tls12Session, { shuffleKey: shuffle12Key, partitionUniqueId: '0-0', body: batch12 }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(TLSv1.2)');
      assertStatus((await commitFiles(worker12.ports.rpc, { applicationId: appId, shuffleId: 112, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 }, { timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'CommitFiles(TLSv1.2)');
      {
        using fc12 = await openSession(worker12.ports.fetch, { tls: tls12Opts, timeoutMs: ctx.timeoutMs });
        const opened12 = requireOpenStream(await openStream(fc12, { shuffleKey: shuffle12Key, fileName: '0-0-0' }, ctx.timeoutMs), 'OpenStream(TLSv1.2) failed');
        assertBytesEqual(batch12, await readAllChunks(fc12, opened12, ctx.timeoutMs), 'TLSv1.2 fetched bytes');
      }

      const tlsMaster = await cluster.startMaster({
        extraProps: sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3', ['rpc']),
      });
      const rpcTlsWorker = await cluster.startWorker({
        id: 'worker-rpc-tls',
        prefix: 'worker',
        master: tlsMaster,
        extraProps: sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3', ['rpc', 'push', 'fetch', 'replicate']),
      });
      assert(
        await probeRawFrameRejection(rpcTlsWorker.ports.rpc, Buffer.from([0, 0, 0, 12, 3, 0, 0, 0, 0]), 3000),
        'TLS-enabled rpc listener did not reject plaintext traffic',
      );
      let rpcDowngradeRejected = false;
      try {
        const badRpc = await connectTls(rpcTlsWorker.ports.rpc, tls12DowngradeOpts, 5000);
        using _badRpcSession = badRpc.session;
      } catch (error) {
        if (isExpectedTlsReject(error)) rpcDowngradeRejected = true;
        else throw error;
      }
      assert(rpcDowngradeRejected, 'TLS 1.3-only rpc listener did not reject TLS 1.2 version downgrade');
      assert(
        await verifyEndpointExists(rpcTlsWorker.ports.rpc, RPC_ENDPOINT.WORKER, { tls: validTls, timeoutMs: ctx.timeoutMs }),
        'TLS-enabled rpc listener did not confirm WorkerEndpoint existence over TLSv1.3',
      );
      assertStatus(
        (
          await reserveSlots(
            rpcTlsWorker.ports.rpc,
            { applicationId: appId, shuffleId: 113, primaryLocations: [makePartitionLocation(rpcTlsWorker)] },
            { tls: validTls, timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(TLS rpc)',
      );

      return 'modern PKCS#12, strict CA-verified TLSv1.3 & TLSv1.2 on rpc/push/fetch/replicate (with live TLS Master), plaintext/untrusted/TLS1.2-downgrade rejection, and 2-worker TLS replication verified';
    },
  },
  {
    id: 'sasl-digest-md5-enforcement',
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
        extraProps: { 'celeborn.auth.enabled': 'true' },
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

      let crossAppRejected = false;
      try {
        const crossRes = await reserveSlots(
          worker.ports.rpc,
          { applicationId: appPush, shuffleId: 99, primaryLocations: [makePartitionLocation(worker)] },
          { sasl, timeoutMs: 5000 },
        );
        if (crossRes.status !== STATUS_CODE.SUCCESS) crossAppRejected = true;
      } catch (error) {
        assertDeterministicAuthReject(error, 'Cross-app ReserveSlots');
        crossAppRejected = true;
      }
      assert(crossAppRejected, `Cross-app ReserveSlots (authenticated as ${appId}, requesting ${appPush}) was NOT rejected`);

      let unauthRpcRejected = false;
      try {
        using unauthFetch = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        if (!(await openStream(unauthFetch, { shuffleKey, fileName: '0-0-0' }, 5000)).ok) unauthRpcRejected = true;
      } catch (error) {
        assertDeterministicAuthReject(error, 'Unauthenticated OpenStream');
        unauthRpcRejected = true;
      }
      assert(unauthRpcRejected, 'Unauthenticated OpenStream RPC was NOT rejected when celeborn.auth.enabled=true');

      let unauthPushRpcRejected = false;
      try {
        using unauthPushRpc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        await mapPartitionHandshake(
          unauthPushRpc,
          { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 1 },
          5000,
        );
      } catch (error) {
        assertDeterministicAuthReject(error, 'Unauthenticated push-port RPC');
        unauthPushRpcRejected = true;
      }
      assert(unauthPushRpcRejected, 'Unauthenticated push-port RPC was NOT rejected when celeborn.auth.enabled=true');

      const unauthMarker = Buffer.from('unauth-must-not-persist');
      let unauthPushRejected = false;
      try {
        using unauthPush = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        const res = await pushData(unauthPush, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 99, unauthMarker) }, 1500);
        if (res.status !== STATUS_CODE.SUCCESS) unauthPushRejected = true;
      } catch (error) {
        if (/Timed out/i.test(errorMessage(error))) {
          unauthPushRejected = true;
        } else {
          assertDeterministicAuthReject(error, 'Unauthenticated PushData');
          unauthPushRejected = true;
        }
      }
      assert(unauthPushRejected, 'Unauthenticated PushData to an active slot was NOT rejected when celeborn.auth.enabled=true');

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

      let crossPushRejected = false;
      try {
        using crossPc = await openSession(worker.ports.push, { sasl: saslPush, timeoutMs: ctx.timeoutMs });
        const res = await pushData(crossPc, { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 77, Buffer.from('cross-app')) }, 1500);
        if (res.status !== STATUS_CODE.SUCCESS) crossPushRejected = true;
      } catch (error) {
        if (/Timed out/i.test(errorMessage(error))) {
          crossPushRejected = true;
        } else {
          assertDeterministicAuthReject(error, 'Cross-app PushData');
          crossPushRejected = true;
        }
      }
      assert(crossPushRejected, `Cross-app PushData (authenticated as ${appPush}, targeting ${appId}) was NOT rejected`);

      let crossCommitRejected = false;
      try {
        const res = await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 2 }, { sasl: saslPush, timeoutMs: 5000 });
        if (res.status !== STATUS_CODE.SUCCESS) crossCommitRejected = true;
      } catch (error) {
        assertDeterministicAuthReject(error, 'Cross-app CommitFiles');
        crossCommitRejected = true;
      }
      assert(crossCommitRejected, `Cross-app CommitFiles (authenticated as ${appPush}, targeting ${appId}) was NOT rejected`);

      let crossFetchRejected = false;
      try {
        using crossFc = await openSession(worker.ports.fetch, { sasl: saslPush, timeoutMs: ctx.timeoutMs });
        if (!(await openStream(crossFc, { shuffleKey, fileName: '0-0-0' }, 5000)).ok) crossFetchRejected = true;
      } catch (error) {
        assertDeterministicAuthReject(error, 'Cross-app OpenStream');
        crossFetchRejected = true;
      }
      assert(crossFetchRejected, `Cross-app OpenStream (authenticated as ${appPush}, targeting ${appId}) was NOT rejected`);
      return 'SASL DIGEST-MD5 enforcement (live Master registration + MasterInternalEndpoint/WorkerInternalEndpoint ApplicationMeta, cross-app authZ on Reserve/Push/Commit/Fetch, unauth/wrong-secret rejection) verified';
    },
  },
  {
    id: 'security-tls-plus-sasl-combined',
    suite: 'core',
    tags: ['security', 'tls', 'sasl'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const tls = await getSharedTlsFixtures();
      const master = await cluster.startMaster({
        internalPort: true,
        extraProps: { 'celeborn.auth.enabled': 'true' },
      });
      const appId = 'oracle-tls-sasl-app';
      const secret = 'oracle-tls-sasl-secret';

      const combinedProps = {
        ...sslPropsFor(tls.serverKeyStore, tls.trustStore, 'TLSv1.3'),
        'celeborn.auth.enabled': 'true',
      };
      const w1 = await cluster.startWorker({
        id: 'worker1',
        prefix: 'worker1',
        master,
        includeInternal: true,
        extraProps: combinedProps,
      });
      const w2 = await cluster.startWorker({
        id: 'worker2',
        prefix: 'worker2',
        master,
        includeInternal: true,
        extraProps: combinedProps,
      });

      {
        using _authSession = await registerApplication(master.ports.rpc, { appId, secret }, ctx.timeoutMs);
      }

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
      const sasl = { appId, secret };
      const shuffleId = 34;
      const shuffleKey = `${appId}-${shuffleId}`;

      const replicaLoc = makePartitionLocation(w2, { id: 0, mode: 1 });
      const primaryLoc = makePartitionLocation(w1, { id: 0, mode: 0, peer: replicaLoc });
      await waitFor(
        async () => {
          const r1 = await reserveSlots(w1.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [primaryLoc] }, { sasl, timeoutMs: ctx.timeoutMs });
          const r2 = await reserveSlots(w2.ports.rpc, { applicationId: appId, shuffleId, replicaLocations: [replicaLoc] }, { sasl, timeoutMs: ctx.timeoutMs });
          assertStatus(r1.status, STATUS_CODE.SUCCESS, 'ReserveSlots(TLS+SASL primary)');
          assertStatus(r2.status, STATUS_CODE.SUCCESS, 'ReserveSlots(TLS+SASL replica)');
          return true;
        },
        { timeoutMs: Math.min(ctx.timeoutMs, 10000), intervalMs: 100, description: 'Workers authenticating TLS+SASL app via live Master' },
      );

      let unauthTlsPushRpcRejected = false;
      try {
        using unauthTlsPush = await openSession(w1.ports.push, { tls: validTls, timeoutMs: ctx.timeoutMs });
        await mapPartitionHandshake(
          unauthTlsPush,
          { shuffleKey, partitionUniqueId: '0-0', attemptId: 0, numPartitions: 1 },
          5000,
        );
      } catch (error) {
        assertDeterministicAuthReject(error, 'Unauthenticated TLS push-port RPC');
        unauthTlsPushRpcRejected = true;
      }
      assert(unauthTlsPushRpcRejected, 'Unauthenticated TLS push client was NOT rejected when both TLS and SASL are enabled');

      let unauthTlsFetchRejected = false;
      try {
        using unauthTlsFetch = await openSession(w1.ports.fetch, { tls: validTls, timeoutMs: ctx.timeoutMs });
        if (!(await openStream(unauthTlsFetch, { shuffleKey, fileName: '0-0-0' }, 5000)).ok) unauthTlsFetchRejected = true;
      } catch (error) {
        assertDeterministicAuthReject(error, 'Unauthenticated TLS OpenStream');
        unauthTlsFetchRejected = true;
      }
      assert(unauthTlsFetchRejected, 'Unauthenticated TLS fetch client was NOT rejected when both TLS and SASL are enabled');

      const batch = buildBatch(0, 0, 0, deterministicPayload('tls-sasl-replicated', 4096));
      {
        using pc = await openSession(w1.ports.push, { tls: validTls, sasl, timeoutMs: ctx.timeoutMs });
        assertStatus((await pushData(pc, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status, STATUS_CODE.SUCCESS, 'PushData(TLS+SASL replicated)');
      }

      assertStatus((await commitFiles(w1.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 }, { sasl, timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'CommitFiles(TLS+SASL primary)');
      assertStatus((await commitFiles(w2.ports.rpc, { applicationId: appId, shuffleId, replicaIds: ['0-0'], mapAttempts: [0], epoch: 1 }, { sasl, timeoutMs: ctx.timeoutMs })).status, STATUS_CODE.SUCCESS, 'CommitFiles(TLS+SASL replica)');

      for (const [label, worker, fileName] of [
        ['primary', w1, '0-0-0'],
        ['replica', w2, '0-0-1'],
      ] as const) {
        using fc = await openSession(worker.ports.fetch, { tls: validTls, sasl, timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc, { shuffleKey, fileName }, ctx.timeoutMs), `OpenStream(TLS+SASL ${label}) failed`);
        assertBytesEqual(batch, await readAllChunks(fc, opened, ctx.timeoutMs), `TLS+SASL ${label} bytes`);
      }
      return 'combined TLSv1.3 mTLS + SASL DIGEST-MD5 enforcement and 2-worker replicated push/commit/fetch verified';
    },
  },
];
