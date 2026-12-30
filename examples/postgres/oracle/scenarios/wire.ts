import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MismatchError, SetupError } from '../errors.ts';
import {
  PG_GSSENC_REQUEST,
  PG_SSL_REQUEST,
  PgStartupError,
  type PgWireClient,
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
    | { id: string; kind: 'malformed-startup'; hexBytes: string }
    | { id: string; kind: 'ssl-request'; allowedReplies: string[] }
    | { id: string; kind: 'gssenc-request'; allowedReplies: string[] }
  >;
  simpleQueries: Array<{
    id: string;
    sql: string;
    cleanupSql?: string;
  }>;
  extendedQueries: Array<{
    id: string;
    sql: string;
    paramOids?: number[];
    params?: string[];
    maxRows?: number;
    expectSuspended?: boolean;
  }>;
  copyRoundTrip: {
    id: string;
    setupSql: string;
    copyInSql: string;
    copyInPayload: string;
    copyOutSql: string;
  };
  listenNotify: {
    id: string;
    channel: string;
    payload: string;
    listenSql: string;
    notifySql: string;
  };
}

function encodeInt16BE(value: number): Buffer {
  const buf = Buffer.alloc(2);
  buf.writeInt16BE(value, 0);
  return buf;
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

function encodeFloat32BE(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeFloatBE(value, 0);
  return buf;
}

function encodeFloat64BE(value: number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeDoubleBE(value, 0);
  return buf;
}

function encodeJsonbBinary(json: string): Buffer {
  return Buffer.concat([Buffer.from([1]), Buffer.from(json, 'utf8')]);
}

async function waitForActiveSleep(observer: PgWireClient, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await observer.query(
      "SELECT count(*)::int FROM pg_stat_activity WHERE query LIKE '%pg_sleep%' AND state = 'active'",
    );
    const count = Number(res.results[0]?.rows[0]?.[0] ?? '0');
    if (res.ok && count >= 1) return;
    await delay(20);
  }
}

export const WIRE_SCENARIOS: readonly Scenario[] = Object.freeze<Scenario[]>([
  {
    id: 'wire-startup-and-protocol-v3',
    category: 'wire-protocol-and-auth',
    unit: 'wire',
    description: 'Differential v3 wire parity: GUCs, malformed probes, Unix sockets, Simple/Extended/portal resume, binary codecs, COPY/CopyFail, LISTEN/NOTIFY, CancelRequest',
    async run(ctx) {
      const suite = JSON.parse(await readFile(suitePath(ctx, 'wire-protocol.json'), 'utf8')) as WireProtocolSuite;
      const trace: string[] = [];
      const refSockDir = join(ctx.workDir, 'ur');
      const candSockDir = join(ctx.workDir, 'uc');
      const enableUnixSockets =
        process.platform !== 'win32' && join(candSockDir, '.s.PGSQL.65535').length < 100;
      if (enableUnixSockets) {
        await Promise.all([
          mkdir(refSockDir, { recursive: true, mode: 0o700 }),
          mkdir(candSockDir, { recursive: true, mode: 0o700 }),
        ]);
      }

      return withPairedServers(
        ctx,
        'wire',
        async (refServer, candServer) => {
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

          if (enableUnixSockets) {
            const refUnix = await refServer.openClient({ useUnixSocket: true });
            const candUnix = await candServer.openClient({ useUnixSocket: true });
            try {
              const rUnix = await refUnix.query("SELECT 'unix-ok'::text AS transport");
              const cUnix = await candUnix.query("SELECT 'unix-ok'::text AS transport");
              const unixDiff = compareOutcomes(rUnix, cUnix, { ordered: true });
              if (unixDiff) {
                throw new MismatchError(`Unix domain socket (-k) query mismatch: ${unixDiff}`, {
                  caseId: 'wire-startup-and-protocol-v3',
                  phaseId: 'unix-socket',
                });
              }
              trace.push('unix-socket:ok');
            } finally {
              refUnix.close();
              candUnix.close();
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
              const diff = compareOutcomes(refOut, candOut, { ordered: true, checkProtocolEvents: true });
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
                const resumeDiff = compareOutcomes(refResume, candResume, {
                  ordered: true,
                  checkProtocolEvents: true,
                });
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
              sql: [
                'SELECT',
                '$1::bool AS b,',
                '($2::int2 + 1)::int2 AS n16,',
                '($3::int4 + 5) AS n32,',
                '($4::int8 * 2) AS n64,',
                '$5::float4 AS f32,',
                '$6::float8 AS f64,',
                '$7::text AS txt,',
                '$8::bytea AS raw,',
                '$9::uuid AS uid,',
                '$10::date AS dt,',
                '$11::jsonb AS jb',
              ].join(' '),
              stmtName: 'stmt_bin',
              portalName: 'portal_bin',
              paramOids: [16, 21, 23, 20, 700, 701, 25, 17, 2950, 1082, 3802],
              params: [
                Buffer.from([1]),
                encodeInt16BE(41),
                encodeInt32BE(37),
                encodeInt64BE(1000000000000n),
                encodeFloat32BE(1.5),
                encodeFloat64BE(-2.25),
                Buffer.from('pg19-binary', 'utf8'),
                Buffer.from([0xde, 0xad, 0xbe, 0xef]),
                Buffer.from('0123456789abcdef0123456789abcdef', 'hex'),
                encodeInt32BE(9500),
                encodeJsonbBinary('{"pg":19}'),
              ],
              paramFormats: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
              resultFormats: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
              closeAfter: true,
            };
            const refBin = await refClient.extendedQuery(binOpts);
            const candBin = await candClient.extendedQuery(binOpts);
            const binDiff = compareOutcomes(refBin, candBin, { ordered: true, checkProtocolEvents: true });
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
            await Promise.all([
              waitForActiveSleep(refListener, 5000),
              waitForActiveSleep(candListener, 5000),
            ]);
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

            await refClient.query("SET statement_timeout = '150ms'");
            await candClient.query("SET statement_timeout = '150ms'");
            const [refTimeout, candTimeout] = await Promise.all([
              refClient.query('SELECT pg_sleep(5)'),
              candClient.query('SELECT pg_sleep(5)'),
            ]);
            await refClient.query('RESET statement_timeout');
            await candClient.query('RESET statement_timeout');
            const timeoutDiff = compareOutcomes(refTimeout, candTimeout, { ordered: true });
            if (timeoutDiff || candTimeout.ok || candTimeout.error?.sqlstate !== '57014') {
              throw new MismatchError(
                `statement_timeout mismatch: ${timeoutDiff ?? `expected 57014, got ok=${candTimeout.ok} sqlstate=${candTimeout.error?.sqlstate}`}`,
                { caseId: 'wire-startup-and-protocol-v3', phaseId: 'statement-timeout' },
              );
            }
            trace.push('statement-timeout:57014');

            return {
              detail: 'differential wire v3 probes, GUCs, Unix socket, simple/extended/resume, 11 binary OID codecs, COPY/CopyFail, LISTEN/NOTIFY, CancelRequest, statement_timeout matched',
              digest: sha256(trace.join('\n')),
            };
          } finally {
            refClient.close();
            candClient.close();
            refListener.close();
            candListener.close();
          }
        },
        enableUnixSockets ? { refSocketDir: refSockDir, candSocketDir: candSockDir } : {},
      );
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
    description: 'Differential SSLRequest upgrade, CA-verified TLS 1.2 & TLS 1.3 handshakes, and pg_hba.conf hostssl/hostnossl enforcement',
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
          '-addext',
          'subjectAltName=IP:127.0.0.1',
        ],
        { isSetup: true, timeoutMs: 30_000 },
      );
      if (gen.status !== 0) {
        throw new SetupError(`Failed to generate ephemeral TLS certificate via openssl: ${asUtf8(gen.stderr)}`);
      }
      await chmod(keyPath, 0o600);
      await chmod(certPath, 0o644);
      const certPem = await readFile(certPath, 'utf8');
      const secret = 'raa-pg19-tls-secret';
      const pwfile = join(ctx.workDir, 'tls.pw');
      await writeFile(pwfile, `${secret}\n`, { mode: 0o600 });
      const hba = [
        'hostnossl all all 127.0.0.1/32 reject',
        'hostssl all all 127.0.0.1/32 scram-sha-256',
      ].join('\n');
      const extraArgs = ['-c', 'ssl=on', '-c', `ssl_cert_file=${certPath}`, '-c', `ssl_key_file=${keyPath}`];
      const initArgs = [
        '--username=postgres',
        '--auth=scram-sha-256',
        '--encoding=UTF8',
        '--locale=C',
        `--pwfile=${pwfile}`,
      ];
      const refServer = new ManagedPgServer({
        role: 'reference',
        postgresBin: ctx.reference.postgres,
        initdbBin: ctx.reference.initdb,
        pgdata: join(ctx.workDir, 'ref-tls-data'),
        exec: ctx.exec,
        password: secret,
        readySsl: true,
        readyTlsOptions: { ca: certPem, rejectUnauthorized: true },
        extraArgs,
        timeoutMs: ctx.queryTimeoutMs,
      });
      const candServer = new ManagedPgServer({
        role: 'candidate',
        postgresBin: ctx.candidate.postgres,
        initdbBin: ctx.candidate.initdb,
        pgdata: join(ctx.workDir, 'cand-tls-data'),
        exec: ctx.exec,
        password: secret,
        readySsl: true,
        readyTlsOptions: { ca: certPem, rejectUnauthorized: true },
        extraArgs,
        timeoutMs: ctx.queryTimeoutMs,
      });
      try {
        refServer.initCluster(initArgs);
        candServer.initCluster(initArgs);
        await Promise.all([
          writeFile(join(refServer.pgdata, 'pg_hba.conf'), `${hba}\n`, 'utf8'),
          writeFile(join(candServer.pgdata, 'pg_hba.conf'), `${hba}\n`, 'utf8'),
        ]);
        await refServer.start();
        await candServer.start();

        const refProbe = await probeRawRequest(refServer.endpoint(), encodeInt32Request(PG_SSL_REQUEST), 3000);
        const candProbe = await probeRawRequest(candServer.endpoint(), encodeInt32Request(PG_SSL_REQUEST), 3000);
        const refReply = refProbe.data.length > 0 ? String.fromCharCode(refProbe.data[0]) : '';
        const candReply = candProbe.data.length > 0 ? String.fromCharCode(candProbe.data[0]) : '';
        if (refReply !== 'S' || candReply !== 'S') {
          throw new MismatchError(`TLS SSLRequest mismatch: reference "${refReply}" vs candidate "${candReply}"`, {
            caseId: 'wire-tls-handshake',
            phaseId: 'ssl-request',
          });
        }

        let plainRejected = false;
        try {
          const plainClient = await candServer.openClient({ ssl: false });
          plainClient.close();
        } catch (error) {
          if (error instanceof PgStartupError && error.pgError.sqlstate === '28000') {
            plainRejected = true;
          }
        }
        if (!plainRejected) {
          throw new MismatchError('pg_hba.conf hostnossl reject did not reject plaintext client with SQLSTATE 28000', {
            caseId: 'wire-tls-handshake',
            phaseId: 'hostnossl-reject',
          });
        }

        const trace: string[] = ['ssl-request:S', 'hostnossl:28000'];
        for (const version of ['TLSv1.2', 'TLSv1.3'] as const) {
          const tlsOptions = {
            ca: certPem,
            rejectUnauthorized: true,
            minVersion: version,
            maxVersion: version,
          };
          const refClient = await refServer.openClient({ ssl: true, tlsOptions });
          const candClient = await candServer.openClient({ ssl: true, tlsOptions });
          try {
            const refRes = await refClient.query(
              `SELECT 19 AS pg_tls, '${version}'::text AS ver, ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()`,
            );
            const candRes = await candClient.query(
              `SELECT 19 AS pg_tls, '${version}'::text AS ver, ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()`,
            );
            const diff = compareOutcomes(refRes, candRes, { ordered: true });
            if (diff) {
              throw new MismatchError(`${version} differential query mismatch: ${diff}`, {
                caseId: 'wire-tls-handshake',
                phaseId: `tls-query-${version}`,
              });
            }
            trace.push(`${version}:${JSON.stringify(canonicalizeOutcome(candRes, { ordered: true }))}`);
          } finally {
            refClient.close();
            candClient.close();
          }
        }
        return {
          detail: 'differential SSLRequest, hostnossl reject (28000), and CA-verified TLS 1.2 & TLS 1.3 queries matched',
          digest: sha256(trace.join('\n')),
        };
      } finally {
        await candServer.stop();
        await refServer.stop();
      }
    },
  },
]);
