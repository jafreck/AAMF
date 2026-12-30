import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MismatchError, SetupError } from '../errors.ts';
import {
  PG_GSSENC_REQUEST,
  PG_SSL_REQUEST,
  PgStartupError,
  canonicalizeOutcome,
  compareOutcomes,
  encodeInt32Request,
  probeRawRequest,
} from '../pgwire.ts';
import { ManagedPgServer } from '../server.ts';
import type { Scenario } from '../types.ts';
import { asUtf8, delay, sha256 } from '../util.ts';
import { suitePath, withPairedServers } from './helpers.ts';

interface WireProtocolSuite {
  probes: Array<
    | { id: string; kind: 'malformed-startup'; hexBytes: string; expectClosedOrError: boolean }
    | { id: string; kind: 'ssl-request'; allowedReplies: string[] }
    | { id: string; kind: 'gssenc-request'; allowedReplies: string[] }
  >;
  simpleQueries: Array<{
    id: string;
    sql: string;
    expectTxStatus?: string;
    expectErrorSqlstate?: string;
    cleanupSql?: string;
    expectResults?: Array<{ commandTag: string; rows: Array<Array<string | null>> }>;
  }>;
  extendedQueries: Array<{
    id: string;
    sql: string;
    paramOids?: number[];
    params?: string[];
    maxRows?: number;
    expectSuspended?: boolean;
    expectColumns?: Array<{ name: string; typeOid: number }>;
    expectRows: Array<Array<string | null>>;
    expectCommandTag?: string;
  }>;
  copyRoundTrip: {
    id: string;
    setupSql: string;
    copyInSql: string;
    copyInPayload: string;
    copyOutSql: string;
    expectCopyOut: string;
  };
  listenNotify: {
    id: string;
    channel: string;
    payload: string;
    listenSql: string;
    notifySql: string;
  };
}

function encodeInt32BE(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeInt32BE(value, 0);
  return buf;
}

function encodeInt64BE(value: bigint): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigInt64BE(value, 0);
  return buf;
}

export const WIRE_SCENARIOS: readonly Scenario[] = Object.freeze<Scenario[]>([
  {
    id: 'wire-startup-and-protocol-v3',
    category: 'wire-protocol-and-auth',
    unit: 'wire',
    description: 'Differential v3 wire parity: GUCs, startup probes, Simple/Extended/portal resume, binary codecs, COPY/CopyFail, LISTEN/NOTIFY, CancelRequest',
    async run(ctx) {
      const suite = JSON.parse(await readFile(suitePath(ctx, 'wire-protocol.json'), 'utf8')) as WireProtocolSuite;
      const trace: string[] = [];
      return withPairedServers(ctx, 'wire', async (refServer, candServer) => {
        const validGuc = ctx.exec(ctx.candidate.postgres, ['-D', candServer.pgdata, '-C', 'server_version'], {
          timeoutMs: 5000,
        });
        const candVersion = asUtf8(validGuc.stdout).trim();
        if (validGuc.status !== 0 || !candVersion.startsWith('19')) {
          throw new MismatchError(
            `Candidate -C server_version did not report PostgreSQL 19: exit=${validGuc.status} out="${candVersion}"`,
            { caseId: 'wire-startup-and-protocol-v3', phaseId: 'guc-validation' },
          );
        }
        const invalidRef = ctx.exec(
          ctx.reference.postgres,
          ['-D', refServer.pgdata, '-c', 'nonexistent_raa_setting=1', '-C', 'server_version'],
          { timeoutMs: 5000, isSetup: true },
        );
        const invalidCand = ctx.exec(
          ctx.candidate.postgres,
          ['-D', candServer.pgdata, '-c', 'nonexistent_raa_setting=1', '-C', 'server_version'],
          { timeoutMs: 5000 },
        );
        if (invalidRef.status === 0 || invalidCand.status === 0) {
          throw new MismatchError('Unknown GUC nonexistent_raa_setting=1 was not rejected at startup', {
            caseId: 'wire-startup-and-protocol-v3',
            phaseId: 'guc-validation',
          });
        }
        trace.push(`guc:${candVersion.split('.')[0]}:invalid-rejected`);

        const refEp = refServer.endpoint();
        const candEp = candServer.endpoint();
        for (const probe of suite.probes) {
          if (probe.kind === 'malformed-startup') {
            const payload = Buffer.from(probe.hexBytes, 'hex');
            const refRes = await probeRawRequest(refEp, payload, 3000);
            const candRes = await probeRawRequest(candEp, payload, 3000);
            const refRej = refRes.closed || (refRes.data.length > 0 && refRes.data[0] === 0x45);
            const candRej = candRes.closed || (candRes.data.length > 0 && candRes.data[0] === 0x45);
            if (!refRej || !candRej) {
              throw new MismatchError(`Malformed startup probe ${probe.id} mismatch (ref=${refRej}, cand=${candRej})`, {
                caseId: 'wire-startup-and-protocol-v3',
                phaseId: probe.id,
              });
            }
            trace.push(`probe:${probe.id}:rejected`);
          } else {
            const req = encodeInt32Request(probe.kind === 'ssl-request' ? PG_SSL_REQUEST : PG_GSSENC_REQUEST);
            const refRes = await probeRawRequest(refEp, req, 3000);
            const candRes = await probeRawRequest(candEp, req, 3000);
            const refReply = refRes.data.length > 0 ? String.fromCharCode(refRes.data[0]) : '';
            const candReply = candRes.data.length > 0 ? String.fromCharCode(candRes.data[0]) : '';
            if (!probe.allowedReplies.includes(candReply) || refReply !== candReply) {
              throw new MismatchError(
                `Probe ${probe.id} reply mismatch: reference "${refReply}" vs candidate "${candReply}"`,
                { caseId: 'wire-startup-and-protocol-v3', phaseId: probe.id },
              );
            }
            trace.push(`probe:${probe.id}:${candReply}`);
          }
        }

        const refClient = await refServer.openClient();
        const candClient = await candServer.openClient();
        const refListener = await refServer.openClient();
        const candListener = await candServer.openClient();
        try {
          if (!candClient.parameters.server_version || !candClient.parameters.server_version.startsWith('19')) {
            throw new MismatchError(
              `Missing or invalid server_version ParameterStatus: ${JSON.stringify(candClient.parameters.server_version)}`,
              { caseId: 'wire-startup-and-protocol-v3', phaseId: 'startup-params' },
            );
          }

          const refEmpty = await refClient.query('');
          const candEmpty = await candClient.query('');
          const emptyDiff = compareOutcomes(refEmpty, candEmpty, { ordered: true });
          if (emptyDiff) {
            throw new MismatchError(`Empty query mismatch: ${emptyDiff}`, {
              caseId: 'wire-startup-and-protocol-v3',
              phaseId: 'empty-query',
            });
          }
          trace.push(`empty:${JSON.stringify(canonicalizeOutcome(candEmpty, { ordered: true }))}`);

          for (const item of suite.simpleQueries) {
            const refOut = await refClient.query(item.sql);
            const candOut = await candClient.query(item.sql);
            const diff = compareOutcomes(refOut, candOut, { ordered: true });
            if (diff) {
              throw new MismatchError(`Simple query ${item.id} mismatch: ${diff}`, {
                caseId: 'wire-startup-and-protocol-v3',
                phaseId: item.id,
              });
            }
            trace.push(`simple:${item.id}:${JSON.stringify(canonicalizeOutcome(candOut, { ordered: true }))}`);
            if (item.cleanupSql) {
              await refClient.query(item.cleanupSql);
              await candClient.query(item.cleanupSql);
            }
          }

          for (const item of suite.extendedQueries) {
            const opts = {
              sql: item.sql,
              stmtName: `stmt_${item.id}`,
              portalName: `portal_${item.id}`,
              paramOids: item.paramOids ?? [],
              params: item.params ?? [],
              maxRows: item.maxRows ?? 0,
              closeAfter: !item.expectSuspended,
            };
            const refOut = await refClient.extendedQuery(opts);
            const candOut = await candClient.extendedQuery(opts);
            const diff = compareOutcomes(refOut, candOut, { ordered: true });
            if (diff) {
              throw new MismatchError(`Extended query ${item.id} mismatch: ${diff}`, {
                caseId: 'wire-startup-and-protocol-v3',
                phaseId: item.id,
              });
            }
            trace.push(`ext:${item.id}:${JSON.stringify(canonicalizeOutcome(candOut, { ordered: true }))}`);
            if (item.expectSuspended) {
              const refResume = await refClient.executePortal(opts.portalName, 0, {
                closePortal: true,
                closeStmt: opts.stmtName,
              });
              const candResume = await candClient.executePortal(opts.portalName, 0, {
                closePortal: true,
                closeStmt: opts.stmtName,
              });
              const resumeDiff = compareOutcomes(refResume, candResume, { ordered: true });
              if (resumeDiff) {
                throw new MismatchError(`Portal resume ${item.id} mismatch: ${resumeDiff}`, {
                  caseId: 'wire-startup-and-protocol-v3',
                  phaseId: `${item.id}-resume`,
                });
              }
              trace.push(`resume:${item.id}:${JSON.stringify(canonicalizeOutcome(candResume, { ordered: true }))}`);
            }
          }

          const binOpts = {
            sql: 'SELECT ($1::int4 + 5) AS n32, ($2::int8 * 2) AS n64',
            stmtName: 'stmt_bin',
            portalName: 'portal_bin',
            paramOids: [23, 20],
            params: [encodeInt32BE(37), encodeInt64BE(1000000000000n)],
            paramFormats: [1, 1],
            resultFormats: [1, 1],
            closeAfter: true,
          };
          const refBin = await refClient.extendedQuery(binOpts);
          const candBin = await candClient.extendedQuery(binOpts);
          const binDiff = compareOutcomes(refBin, candBin, { ordered: true });
          if (binDiff) {
            throw new MismatchError(`Binary format query mismatch: ${binDiff}`, {
              caseId: 'wire-startup-and-protocol-v3',
              phaseId: 'binary-codecs',
            });
          }
          trace.push(`binary:${JSON.stringify(canonicalizeOutcome(candBin, { ordered: true }))}`);

          const copy = suite.copyRoundTrip;
          const refSetup = await refClient.query(copy.setupSql);
          const candSetup = await candClient.query(copy.setupSql);
          const setupDiff = compareOutcomes(refSetup, candSetup, { ordered: true });
          if (setupDiff) {
            throw new MismatchError(`COPY setup mismatch: ${setupDiff}`, {
              caseId: 'wire-startup-and-protocol-v3',
              phaseId: copy.id,
            });
          }
          const refCopyIn = await refClient.query(copy.copyInSql, { copyInData: copy.copyInPayload });
          const candCopyIn = await candClient.query(copy.copyInSql, { copyInData: copy.copyInPayload });
          const copyInDiff = compareOutcomes(refCopyIn, candCopyIn, { ordered: true });
          if (copyInDiff) {
            throw new MismatchError(`COPY IN mismatch: ${copyInDiff}`, {
              caseId: 'wire-startup-and-protocol-v3',
              phaseId: copy.id,
            });
          }
          const refCopyOut = await refClient.query(copy.copyOutSql);
          const candCopyOut = await candClient.query(copy.copyOutSql);
          const copyOutDiff = compareOutcomes(refCopyOut, candCopyOut, { ordered: true });
          if (copyOutDiff) {
            throw new MismatchError(`COPY OUT mismatch: ${copyOutDiff}`, {
              caseId: 'wire-startup-and-protocol-v3',
              phaseId: copy.id,
            });
          }
          const refCopyFail = await refClient.query(copy.copyInSql, { copyFailReason: 'client-cancelled' });
          const candCopyFail = await candClient.query(copy.copyInSql, { copyFailReason: 'client-cancelled' });
          const copyFailDiff = compareOutcomes(refCopyFail, candCopyFail, { ordered: true });
          if (copyFailDiff || candCopyFail.ok || candCopyFail.error?.sqlstate !== '57014') {
            throw new MismatchError(
              `CopyFail mismatch: ${copyFailDiff ?? `expected 57014, got ok=${candCopyFail.ok} sqlstate=${candCopyFail.error?.sqlstate}`}`,
              { caseId: 'wire-startup-and-protocol-v3', phaseId: 'copy-fail' },
            );
          }
          trace.push(`copy:${JSON.stringify(canonicalizeOutcome(candCopyOut, { ordered: true }))}:fail=57014`);

          const ln = suite.listenNotify;
          await refListener.query(ln.listenSql);
          await candListener.query(ln.listenSql);
          await refClient.query(ln.notifySql);
          await candClient.query(ln.notifySql);
          const refPoll = await refListener.query('SELECT 1');
          const candPoll = await candListener.query('SELECT 1');
          const lnDiff = compareOutcomes(refPoll, candPoll, { ordered: true });
          if (lnDiff || !candPoll.notifications.some(n => n.channel === ln.channel && n.payload === ln.payload)) {
            throw new MismatchError(lnDiff ?? `LISTEN/NOTIFY missing payload ${ln.payload} on ${ln.channel}`, {
              caseId: 'wire-startup-and-protocol-v3',
              phaseId: ln.id,
            });
          }
          trace.push(`notify:${ln.channel}:${ln.payload}`);

          const refSleep = refClient.query('SELECT pg_sleep(10)');
          const candSleep = candClient.query('SELECT pg_sleep(10)');
          await delay(150);
          await Promise.all([refClient.sendCancel(), candClient.sendCancel()]);
          const [refCancelled, candCancelled] = await Promise.all([refSleep, candSleep]);
          const cancelDiff = compareOutcomes(refCancelled, candCancelled, { ordered: true });
          if (cancelDiff || candCancelled.ok || candCancelled.error?.sqlstate !== '57014') {
            throw new MismatchError(
              `CancelRequest mismatch: ${cancelDiff ?? `expected 57014, got ok=${candCancelled.ok} sqlstate=${candCancelled.error?.sqlstate}`}`,
              { caseId: 'wire-startup-and-protocol-v3', phaseId: 'cancel-request' },
            );
          }
          trace.push('cancel:57014');

          return {
            detail: 'differential wire v3 probes, GUCs, simple/extended/resume, binary codecs, COPY/CopyFail, LISTEN/NOTIFY, CancelRequest matched',
            digest: sha256(trace.join('\n')),
          };
        } finally {
          refClient.close();
          candClient.close();
          refListener.close();
          candListener.close();
        }
      });
    },
  },
  {
    id: 'wire-scram-sha256-auth',
    category: 'wire-protocol-and-auth',
    unit: 'auth',
    description: 'Strict SCRAM-SHA-256, MD5, and password authentication with 28P01 rejection parity',
    async run(ctx) {
      const secret = 'raa-pg19-auth-secret';
      const methods = ['scram-sha-256', 'md5', 'password'] as const;
      const trace: string[] = [];
      for (const method of methods) {
        const pgdata = join(ctx.workDir, `auth-${method}-data`);
        const pwfile = join(ctx.workDir, `auth-${method}.pw`);
        await writeFile(pwfile, `${secret}\n`, { mode: 0o600 });
        const server = new ManagedPgServer({
          role: 'candidate',
          postgresBin: ctx.candidate.postgres,
          initdbBin: ctx.candidate.initdb,
          pgdata,
          exec: ctx.exec,
          password: secret,
          timeoutMs: ctx.queryTimeoutMs,
        });
        try {
          server.initCluster([
            '--username=postgres',
            `--auth=${method}`,
            '--encoding=UTF8',
            '--locale=C',
            `--pwfile=${pwfile}`,
          ]);
          await server.start();
          const okClient = await server.openClient({ password: secret });
          try {
            const res = await okClient.query('SELECT 1 AS auth_ok');
            if (!res.ok || res.results[0]?.rows[0]?.[0] !== '1') {
              throw new MismatchError(`${method} authenticated query failed`, {
                caseId: 'wire-scram-sha256-auth',
                phaseId: `${method}-accept`,
              });
            }
          } finally {
            okClient.close();
          }
          let got28P01 = false;
          try {
            const badClient = await server.openClient({ password: `${secret}-wrong` });
            badClient.close();
          } catch (error) {
            if (error instanceof PgStartupError && error.pgError.sqlstate === '28P01') {
              got28P01 = true;
            }
          }
          if (!got28P01) {
            throw new MismatchError(`${method} did not reject invalid password with PgStartupError SQLSTATE 28P01`, {
              caseId: 'wire-scram-sha256-auth',
              phaseId: `${method}-reject`,
            });
          }
          trace.push(`${method}:ok:28P01`);
        } finally {
          await server.stop();
        }
      }
      return {
        detail: 'SCRAM-SHA-256, MD5, and cleartext password auth accepted valid secret and rejected wrong secret with 28P01',
        digest: sha256(trace.join('\n')),
      };
    },
  },
  {
    id: 'wire-tls-handshake',
    category: 'wire-protocol-and-auth',
    unit: 'tls',
    description: 'SSLRequest upgrade, TLS 1.2/1.3 handshake, and encrypted query execution',
    async run(ctx) {
      const keyPath = join(ctx.workDir, 'server.key');
      const certPath = join(ctx.workDir, 'server.crt');
      const gen = ctx.exec(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          keyPath,
          '-out',
          certPath,
          '-days',
          '1',
          '-subj',
          '/CN=127.0.0.1',
        ],
        { isSetup: true, timeoutMs: 30_000 },
      );
      if (gen.status !== 0) {
        throw new SetupError(`Failed to generate ephemeral TLS certificate via openssl: ${asUtf8(gen.stderr)}`);
      }
      await chmod(keyPath, 0o600);
      await chmod(certPath, 0o644);
      const server = new ManagedPgServer({
        role: 'candidate',
        postgresBin: ctx.candidate.postgres,
        initdbBin: ctx.candidate.initdb,
        pgdata: join(ctx.workDir, 'tls-data'),
        exec: ctx.exec,
        extraArgs: ['-c', 'ssl=on', '-c', `ssl_cert_file=${certPath}`, '-c', `ssl_key_file=${keyPath}`],
        timeoutMs: ctx.queryTimeoutMs,
      });
      try {
        server.initCluster();
        await server.start();
        const probe = await probeRawRequest(server.endpoint(), encodeInt32Request(PG_SSL_REQUEST), 3000);
        const reply = probe.data.length > 0 ? String.fromCharCode(probe.data[0]) : '';
        if (reply !== 'S') {
          throw new MismatchError(`TLS-enabled server replied "${reply}" to SSLRequest, expected "S"`, {
            caseId: 'wire-tls-handshake',
            phaseId: 'ssl-request',
          });
        }
        const tlsClient = await server.openClient({
          ssl: true,
          tlsOptions: { rejectUnauthorized: false },
        });
        try {
          const res = await tlsClient.query('SELECT 19 AS pg_tls');
          if (!res.ok || res.results[0]?.rows[0]?.[0] !== '19') {
            throw new MismatchError(`TLS query failed: [${res.error?.sqlstate}] ${res.error?.message}`, {
              caseId: 'wire-tls-handshake',
              phaseId: 'tls-query',
            });
          }
          return {
            detail: 'SSLRequest returned S, TLS handshake succeeded, and encrypted query matched',
            digest: sha256(JSON.stringify(canonicalizeOutcome(res, { ordered: true }))),
          };
        } finally {
          tlsClient.close();
        }
      } finally {
        await server.stop();
      }
    },
  },
]);
