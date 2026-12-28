import { HandleResponseSchema, parseApiJson } from '../client/openapi.ts';
import { httpRequest, nextRequestId, openSession, probeRawFrameRejection } from '../client/session.ts';
import {
  commitFiles,
  destroyWorkerSlots,
  openStream,
  pushData,
  readAllChunks,
  reserveSlots,
  verifyEndpointExists,
} from '../client/worker-client.ts';
import { assert, assertBytesEqual, assertStatus, delay, requireOpenStream } from '../harness/assert.ts';
import {
  type WorkerPortRole,
  assertNoMasterValidationErrors,
  createClusterHarness,
  makePartitionLocation,
  waitForExitOrTimeout,
} from '../harness/cluster.ts';
import { buildBatch, deterministicPayload } from '../wire/batch.ts';
import { FRAME_TYPE, PARTITION_TYPE, RPC_ENDPOINT, STATUS_CODE, decodeRpcResponseFrame, encodePushDataFrame } from '../wire/frame.ts';
import { WorkerEventType } from '../wire/transport.ts';
import type { Scenario } from './types.ts';

export const TRANSPORT_SCENARIOS: readonly Scenario[] = [
  {
    id: 'startup-registration-and-malformed-input',
    suite: 'core',
    gate: true,
    tags: ['transport', 'gate'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({ id: 'worker', prefix: 'worker' });
      const invalidType = Buffer.alloc(9);
      invalidType[4] = 127;
      const negativeSize = Buffer.alloc(9);
      negativeSize.writeInt32BE(-1, 0);
      negativeSize[4] = FRAME_TYPE.RPC_REQUEST;
      negativeSize.writeInt32BE(-5, 5);
      const oversizedFrame = Buffer.alloc(9);
      oversizedFrame.writeInt32BE(0x7fffffff, 0);
      oversizedFrame[4] = FRAME_TYPE.RPC_REQUEST;
      oversizedFrame.writeInt32BE(0, 5);

      const roles: readonly WorkerPortRole[] = ['rpc', 'push', 'fetch', 'replicate'];
      for (const role of roles) {
        assert(
          await probeRawFrameRejection(worker.ports[role], invalidType, 3000),
          `Worker ${role} listener did not close connection on invalid frame type 127`,
        );
        assert(
          await probeRawFrameRejection(worker.ports[role], negativeSize, 3000),
          `Worker ${role} listener did not reject negative frame lengths`,
        );
        if (ctx.subjectKind === 'rust') {
          assert(
            await probeRawFrameRejection(worker.ports[role], oversizedFrame, 3000),
            `Worker ${role} listener did not reject oversized frame length 0x7fffffff`,
          );
        }
      }
      assert(!worker.exited, `Worker crashed after malformed frame probes\n${worker.output}`);
      assert(
        await verifyEndpointExists(worker.ports.rpc, RPC_ENDPOINT.WORKER, { timeoutMs: ctx.timeoutMs }),
        'Worker endpoint-verifier did not confirm WorkerEndpoint existence',
      );
      const regs = (ctx.masters?.registrationsFor('master') ?? []).filter(r => r.rpcPort === worker.ports.rpc);
      assert(
        regs.length >= 1 && regs[0].disks.length >= 1 && regs[0].disks.every(d => d.mountPoint && d.usableSpace > 0n),
        'PbRegisterWorker must report >=1 healthy disk with mountPoint and usableSpace > 0',
      );
      assertNoMasterValidationErrors(ctx);
      return 'loopback listeners bound, malformed frames rejected safely, WorkerEndpoint and disk registration verified';
    },
  },
  {
    id: 'settings-validation',
    suite: 'core',
    rustOnly: true,
    tags: ['transport', 'config'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const badWorker = await cluster.startWorker({
        id: 'worker-bad-conf',
        prefix: 'worker',
        waitForRegister: false,
        extraProps: { 'celeborn.worker.definitelyUnknownOption': 'true' },
      });
      const exited = await waitForExitOrTimeout(badWorker.child, Math.min(ctx.timeoutMs, 10000));
      assert(exited, 'Worker did not exit on unknown celeborn.worker.* setting');
      assert(
        badWorker.exit?.code !== 0,
        'Worker exited with 0 on unknown celeborn.worker.* setting; expected non-zero exit',
      );

      const goodWorker = await cluster.startWorker({
        id: 'worker-shared-conf',
        prefix: 'worker',
        extraProps: {
          'celeborn.master.ha.enabled': 'false',
          'celeborn.client.push.buffer.max.size': '256k',
          'celeborn.metrics.conf.*.sink.prometheusServlet.class':
            'org.apache.celeborn.common.metrics.sink.PrometheusServlet',
        },
      });
      assert(
        !goodWorker.exited,
        `Worker failed to start with non-worker and metrics wildcard properties\n${goodWorker.output}`,
      );
      assertNoMasterValidationErrors(ctx);
      return 'rejected unknown celeborn.worker.* setting and accepted shared namespaces + metrics wildcards';
    },
  },
  {
    id: 'cpp-v2-serde-and-packed-reserve',
    suite: 'core',
    tags: ['transport', 'serde', 'packed'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const w1 = await cluster.startWorker({ id: 'worker1', prefix: 'worker1' });
      const w2 = await cluster.startWorker({ id: 'worker2', prefix: 'worker2' });
      const appId = 'oracle-v2-serde';
      const shuffleId = 15;
      const shuffleKey = `${appId}-${shuffleId}`;

      const r0 = makePartitionLocation(w2, { id: 0, epoch: 0, mode: 1 });
      const p0 = makePartitionLocation(w1, { id: 0, epoch: 0, mode: 0, peer: r0 });
      const rSolo = makePartitionLocation(w1, { id: 1, epoch: 0, mode: 1 });
      assertStatus(
        (
          await reserveSlots(
            w1.ports.rpc,
            { applicationId: appId, shuffleId, packedLocations: [p0, rSolo], partitionType: PARTITION_TYPE.REDUCE },
            { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(V2 + packedLocations primary+peer+replica)',
      );
      assertStatus(
        (
          await reserveSlots(
            w2.ports.rpc,
            { applicationId: appId, shuffleId, packedLocations: [r0], partitionType: PARTITION_TYPE.REDUCE },
            { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(V2 + packedLocations replica)',
      );

      const batch = buildBatch(0, 0, 0, deterministicPayload('v2-packed-payload', 4096));
      {
        using push = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus(
          (await pushData(push, { shuffleKey, partitionUniqueId: '0-0', body: batch }, ctx.timeoutMs)).status,
          STATUS_CODE.SUCCESS,
          'PushData(V2 packed replicated)',
        );
      }

      const commit1 = await commitFiles(
        w1.ports.rpc,
        { applicationId: appId, shuffleId, primaryIds: ['0-0'], replicaIds: ['1-0'], mapAttempts: [0], epoch: 1 },
        { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
      );
      assertStatus(commit1.status, STATUS_CODE.SUCCESS, 'CommitFiles(V2 epoch 1 worker1)');
      assert(commit1.committedPrimaryIds.includes('0-0'), 'CommitFiles(V2) missing 0-0');

      const commit2 = await commitFiles(
        w2.ports.rpc,
        { applicationId: appId, shuffleId, replicaIds: ['0-0'], mapAttempts: [0], epoch: 1 },
        { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
      );
      assertStatus(commit2.status, STATUS_CODE.SUCCESS, 'CommitFiles(V2 epoch 1 worker2)');
      assert(commit2.committedReplicaIds.includes('0-0'), 'CommitFiles(V2 worker2) missing replica 0-0');

      const commitDup = await commitFiles(
        w1.ports.rpc,
        { applicationId: appId, shuffleId, primaryIds: ['0-0'], replicaIds: ['1-0'], mapAttempts: [0], epoch: 1 },
        { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
      );
      assertStatus(commitDup.status, STATUS_CODE.SUCCESS, 'CommitFiles(V2 idempotent retry)');
      assert(commitDup.committedPrimaryIds.includes('0-0'), 'Idempotent CommitFiles retry missing 0-0');

      assertStatus(
        (
          await commitFiles(
            w1.ports.rpc,
            { applicationId: appId, shuffleId: 999, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 },
            { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SHUFFLE_UNREGISTERED,
        'CommitFiles(unknown shuffle)',
      );

      for (const [label, targetWorker, fileName] of [
        ['V2 packed primary', w1, '0-0-0'],
        ['V2 packed peer replica', w2, '0-0-1'],
      ] as const) {
        using fc = await openSession(targetWorker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(
          await openStream(fc, { shuffleKey, fileName }, ctx.timeoutMs),
          `OpenStream(${label}) failed`,
        );
        assertBytesEqual(batch, await readAllChunks(fc, opened, ctx.timeoutMs), `${label} fetched bytes`);
      }

      const destroyShuffleKey = `${appId}-16`;
      assertStatus(
        (
          await reserveSlots(
            w1.ports.rpc,
            { applicationId: appId, shuffleId: 16, packedLocations: [makePartitionLocation(w1, { id: 0, epoch: 0 })] },
            { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(V2 destroy target)',
      );
      assertStatus(
        (
          await destroyWorkerSlots(
            w1.ports.rpc,
            { shuffleKey: destroyShuffleKey, primaryLocations: ['0-0'] },
            { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
          )
        ).status,
        STATUS_CODE.SUCCESS,
        'DestroyWorkerSlots(V2)',
      );
      {
        using postDestroy = await openSession(w1.ports.push, { timeoutMs: ctx.timeoutMs });
        const afterDestroy = await pushData(
          postDestroy,
          { shuffleKey: destroyShuffleKey, partitionUniqueId: '0-0', body: batch },
          ctx.timeoutMs,
        );
        assert(afterDestroy.status !== STATUS_CODE.SUCCESS, 'PushData to destroyed slot must not succeed (got SUCCESS)');
      }
      const commitDestroyed = await commitFiles(
        w1.ports.rpc,
        { applicationId: appId, shuffleId: 16, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 },
        { serdeVersion: 'V2', timeoutMs: ctx.timeoutMs },
      );
      assert(
        !commitDestroyed.committedPrimaryIds.includes('0-0'),
        `Destroyed slot 0-0 must not commit (got status=${commitDestroyed.status})`,
      );
      assertNoMasterValidationErrors(ctx);
      return 'V2 (0xff) serde, PbPackedPartitionLocationsPair (peer+replica), idempotent CommitFiles, SHUFFLE_UNREGISTERED, and verified DestroyWorkerSlots passed';
    },
  },
  {
    id: 'exit-modes-and-cli-flags',
    suite: 'core',
    tags: ['transport', 'cli', 'lifecycle'],
    async run(ctx) {
      assert(ctx.masters, 'Mock masters required');
      await using cluster = createClusterHarness(ctx);
      const wDecomm = await cluster.startWorker({
        id: 'worker-cli-decomm',
        prefix: 'worker',
        cliArgs: ({ confPath, ports }) => ['-h', '127.0.0.1', '-p', String(ports.rpc), '--properties-file', confPath],
        extraProps: {
          'celeborn.worker.heartbeat.timeout': '2000',
          'celeborn.worker.decommission.checkInterval': '100ms',
          'celeborn.worker.decommission.forceExitTimeout': '15s',
        },
      });

      const appId = 'oracle-exit-modes';
      const shuffleId = 23;
      const shuffleKey = `${appId}-${shuffleId}`;
      assertStatus(
        (
          await reserveSlots(wDecomm.ports.rpc, {
            applicationId: appId,
            shuffleId,
            primaryLocations: [makePartitionLocation(wDecomm, { id: 0, epoch: 0 })],
          })
        ).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(DECOMMISSION exit)',
      );
      {
        using pc = await openSession(wDecomm.ports.push, { timeoutMs: ctx.timeoutMs });
        assertStatus(
          (
            await pushData(
              pc,
              { shuffleKey, partitionUniqueId: '0-0', body: buildBatch(0, 0, 0, deterministicPayload('decomm-exit', 1024)) },
              ctx.timeoutMs,
            )
          ).status,
          STATUS_CODE.SUCCESS,
          'PushData(DECOMMISSION exit)',
        );
      }
      assertStatus(
        (await commitFiles(wDecomm.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(DECOMMISSION exit)',
      );

      ctx.masters.setWorkerEvent(WorkerEventType.Decommission);
      await ctx.masters.waitFor(
        () => ctx.masters!.decommissionReports().some(r => r.workers.some(w => w.rpcPort === wDecomm.ports.rpc)),
        Math.min(ctx.timeoutMs, 15000),
        'REPORT_WORKER_DECOMMISSION on WorkerEventType.DECOMMISSION',
      );
      assertStatus(
        (
          await reserveSlots(wDecomm.ports.rpc, {
            applicationId: appId,
            shuffleId: 24,
            primaryLocations: [makePartitionLocation(wDecomm, { id: 0, epoch: 0 })],
          })
        ).status,
        STATUS_CODE.WORKER_SHUTDOWN,
        'ReserveSlots during DECOMMISSION',
      );

      ctx.masters.addExpiredShuffle(shuffleKey);
      const decommExited = await waitForExitOrTimeout(wDecomm.child, Math.min(ctx.timeoutMs, 20000));
      assert(decommExited, 'Worker did not exit after DECOMMISSION shuffle expired');
      assert(wDecomm.exit?.code === 0, `DECOMMISSION worker exited with code=${wDecomm.exit?.code}; expected 0`);

      ctx.masters.reset();
      const wImm = await cluster.startWorker({ id: 'worker-immediately', prefix: 'worker' });
      const immResp = parseApiJson(
        await httpRequest(
          wImm.ports.http,
          { method: 'POST', path: '/api/v1/workers/exit', body: JSON.stringify({ type: 'IMMEDIATELY' }), contentType: 'application/json' },
          ctx.timeoutMs,
        ),
        HandleResponseSchema,
        'POST /api/v1/workers/exit IMMEDIATELY',
      );
      assert(immResp.success, 'POST /api/v1/workers/exit IMMEDIATELY returned success=false');
      const immExited = await waitForExitOrTimeout(wImm.child, Math.min(ctx.timeoutMs, 20000));
      assert(immExited, 'Worker did not exit on POST /api/v1/workers/exit IMMEDIATELY');
      assert(wImm.exit?.code === 0, `IMMEDIATELY worker exited with code=${wImm.exit?.code}; expected 0`);
      assert(
        ctx.masters.workerLostReports().some(r => r.rpcPort === wImm.ports.rpc),
        `Expected WorkerLost (WORKER_LOST) report on IMMEDIATELY exit for rpcPort=${wImm.ports.rpc}`,
      );
      assertNoMasterValidationErrors(ctx);
      return 'CLI -h/-p flags, WorkerEventType.DECOMMISSION drain-then-exit, and HTTP IMMEDIATELY exit verified';
    },
  },
  {
    id: 'transport-fragmented-and-coalesced-frames',
    suite: 'core',
    tags: ['transport', 'framing'],
    async run(ctx) {
      await using cluster = createClusterHarness(ctx);
      const worker = await cluster.startWorker({ id: 'worker', prefix: 'worker' });
      const appId = 'oracle-framing';
      const shuffleId = 25;
      const shuffleKey = `${appId}-${shuffleId}`;

      assertStatus(
        (await reserveSlots(worker.ports.rpc, { applicationId: appId, shuffleId, primaryLocations: [makePartitionLocation(worker)] })).status,
        STATUS_CODE.SUCCESS,
        'ReserveSlots(framing)',
      );

      const b0 = buildBatch(0, 0, 0, deterministicPayload('frag-0', 2048));
      const b1 = buildBatch(0, 0, 1, deterministicPayload('coal-1', 2048));
      const b2 = buildBatch(0, 0, 2, deterministicPayload('coal-2', 2048));

      {
        using pc = await openSession(worker.ports.push, { timeoutMs: ctx.timeoutMs });
        const req0 = nextRequestId();
        const frame0 = encodePushDataFrame({ requestId: req0, shuffleKey, partitionUniqueId: '0-0', body: b0 });
        pc.write(frame0.subarray(0, 3));
        await delay(15);
        pc.write(frame0.subarray(3, 14));
        await delay(15);
        const reply0 = await pc.sendRpc(req0, frame0.subarray(14), ctx.timeoutMs);
        assert(decodeRpcResponseFrame(reply0).body.length === 0, 'Fragmented PushData did not succeed');

        const req1 = nextRequestId();
        const req2 = nextRequestId();
        const frame1 = encodePushDataFrame({ requestId: req1, shuffleKey, partitionUniqueId: '0-0', body: b1 });
        const frame2 = encodePushDataFrame({ requestId: req2, shuffleKey, partitionUniqueId: '0-0', body: b2 });
        const p1 = pc.expectRpc(req1, ctx.timeoutMs);
        const p2 = pc.expectRpc(req2, ctx.timeoutMs);
        pc.write(Buffer.concat([frame1, frame2]));
        const [r1, r2] = await Promise.all([p1, p2]);
        assert(decodeRpcResponseFrame(r1).body.length === 0 && decodeRpcResponseFrame(r2).body.length === 0, 'Coalesced PushData frames failed');
      }

      assertStatus(
        (await commitFiles(worker.ports.rpc, { applicationId: appId, shuffleId, primaryIds: ['0-0'], mapAttempts: [0], epoch: 1 })).status,
        STATUS_CODE.SUCCESS,
        'CommitFiles(framing)',
      );
      {
        using fc = await openSession(worker.ports.fetch, { timeoutMs: ctx.timeoutMs });
        const opened = requireOpenStream(await openStream(fc, { shuffleKey, fileName: '0-0-0' }, ctx.timeoutMs), 'OpenStream(framing) failed');
        assertBytesEqual(Buffer.concat([b0, b1, b2]), await readAllChunks(fc, opened, ctx.timeoutMs), 'fragmented + coalesced bytes');
      }
      assertNoMasterValidationErrors(ctx);
      return 'mid-header/mid-body fragmented TCP writes and coalesced multi-frame writes verified';
    },
  },
];
