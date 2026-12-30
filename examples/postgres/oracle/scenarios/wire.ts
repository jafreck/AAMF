import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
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
import type { ExecFn, Scenario } from '../types.ts';
import { asUtf8, delay, sha256 } from '../util.ts';
import { assertDiffQuery, withPairedServers } from './helpers.ts';

const CASE_WIRE = 'wire-startup-and-protocol-v3';
const CASE_AUTH = 'wire-scram-sha256-auth';
const CASE_TLS = 'wire-tls-handshake';

const MALFORMED_PROBES: ReadonlyArray<readonly [string, string]> = [
  ['malformed-startup-protocol-version', '00000008deadbeef'],
  ['malformed-startup-oversized-length', '7fffffff00030000'],
  ['malformed-startup-undersized-length', '0000000300030000'],
  ['malformed-startup-truncated', '00000040000300007573657200'],
];

const PLAN_TOGGLES: ReadonlyArray<readonly [string, string, readonly string[]]> = [
  ['no-seqscan', 'SET LOCAL enable_seqscan = off', []],
  ['no-indexscan', 'SET LOCAL enable_indexscan = off; SET LOCAL enable_bitmapscan = off', ['Index Scan', 'Index Only Scan', 'Bitmap Index Scan']],
  ['no-hashjoin', 'SET LOCAL enable_hashjoin = off', ['Hash Join']],
  ['no-mergejoin', 'SET LOCAL enable_mergejoin = off', ['Merge Join']],
  ['no-nestloop', 'SET LOCAL enable_nestloop = off', ['Nested Loop']],
  ['no-hashagg', 'SET LOCAL enable_hashagg = off', ['HashAggregate']],
];

function collectPlanNodeTypes(node: unknown, out: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectPlanNodeTypes(item, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj['Node Type'] === 'string') out.add(obj['Node Type']);
  if (obj.Plan) collectPlanNodeTypes(obj.Plan, out);
  if (Array.isArray(obj.Plans)) collectPlanNodeTypes(obj.Plans, out);
}

function runOpenssl(exec: ExecFn, args: string[], label: string): void {
  const res = exec('openssl', args, { isSetup: true, timeoutMs: 30_000 });
  if (res.status !== 0) throw new SetupError(`Failed to ${label} via openssl: ${asUtf8(res.stderr)}`);
}

function bufOf(size: number, write: (b: Buffer) => void): Buffer {
  const b = Buffer.allocUnsafe(size);
  write(b);
  return b;
}

async function waitForActiveSleep(observer: PgWireClient, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await observer.query(
      "SELECT count(*)::int FROM pg_stat_activity WHERE query LIKE '%pg_sleep%' AND state = 'active'",
    );
    if (res.ok && Number(res.results[0]?.rows[0]?.[0] ?? '0') >= 1) return;
    await delay(20);
  }
}

export const WIRE_SCENARIOS: readonly Scenario[] = Object.freeze<Scenario[]>([
  {
    id: CASE_WIRE,
    category: 'wire-protocol-and-auth',
    unit: 'wire',
    description:
      'Differential v3 wire parity: GUCs, malformed probes, Unix sockets, Simple/Extended/portal resume, binary codecs, COPY/CopyFail, LISTEN/NOTIFY, CancelRequest, statement_timeout, SQL/XML, and plan-toggle equivalence',
    async run(ctx) {
      const trace: string[] = [];
      const refSockDir = join(ctx.workDir, 'ur');
      const candSockDir = join(ctx.workDir, 'uc');
      const enableUnixSockets = process.platform !== 'win32' && join(candSockDir, '.s.PGSQL.65535').length < 100;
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
            throw new MismatchError(`Candidate -C server_version did not report PostgreSQL 19: "${candVersion}"`, {
              caseId: CASE_WIRE,
              phaseId: 'guc-validation',
            });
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
              caseId: CASE_WIRE,
              phaseId: 'guc-validation',
            });
          }
          trace.push(`guc:${candVersion.split('.')[0]}:invalid-rejected`);

          const refEp = refServer.endpoint();
          const candEp = candServer.endpoint();
          for (const [id, hex] of MALFORMED_PROBES) {
            const payload = Buffer.from(hex, 'hex');
            const [r, c] = await Promise.all([probeRawRequest(refEp, payload, 3000), probeRawRequest(candEp, payload, 3000)]);
            const refRej = r.closed || (r.data.length > 0 && r.data[0] === 0x45);
            const candRej = c.closed || (c.data.length > 0 && c.data[0] === 0x45);
            if (!refRej || !candRej) {
              throw new MismatchError(`Malformed startup probe ${id} mismatch (ref=${refRej}, cand=${candRej})`, {
                caseId: CASE_WIRE,
                phaseId: id,
              });
            }
            trace.push(`probe:${id}:rejected`);
          }
          for (const [id, code, allowed] of [
            ['ssl-request', PG_SSL_REQUEST, ['S', 'N']],
            ['gssenc-request', PG_GSSENC_REQUEST, ['G', 'N']],
          ] as const) {
            const req = encodeInt32Request(code);
            const [r, c] = await Promise.all([probeRawRequest(refEp, req, 3000), probeRawRequest(candEp, req, 3000)]);
            const refReply = r.data.length > 0 ? String.fromCharCode(r.data[0]) : '';
            const candReply = c.data.length > 0 ? String.fromCharCode(c.data[0]) : '';
            if (!allowed.includes(candReply as never) || refReply !== candReply) {
              throw new MismatchError(`Probe ${id} reply mismatch: ref "${refReply}" vs cand "${candReply}"`, {
                caseId: CASE_WIRE,
                phaseId: id,
              });
            }
            trace.push(`probe:${id}:${candReply}`);
          }

          if (enableUnixSockets) {
            const [refUnix, candUnix] = await Promise.all([
              refServer.openClient({ useUnixSocket: true }),
              candServer.openClient({ useUnixSocket: true }),
            ]);
            try {
              await assertDiffQuery(refUnix, candUnix, "SELECT 'unix-ok'::text AS transport", CASE_WIRE, 'unix-socket');
              trace.push('unix-socket:ok');
            } finally {
              refUnix.close();
              candUnix.close();
            }
          }

          const [refClient, candClient, refListener, candListener] = await Promise.all([
            refServer.openClient(),
            candServer.openClient(),
            refServer.openClient(),
            candServer.openClient(),
          ]);
          try {
            if (!candClient.parameters.server_version?.startsWith('19')) {
              throw new MismatchError(
                `Invalid server_version ParameterStatus: ${JSON.stringify(candClient.parameters.server_version)}`,
                { caseId: CASE_WIRE, phaseId: 'startup-params' },
              );
            }

            const simpleChecks: ReadonlyArray<readonly [string, string, string?]> = [
              ['empty-query', ''],
              ['simple-multi-statement', "SELECT 1 AS a; SELECT 'hello'::text AS b, NULL::int AS c"],
              ['simple-error-tx-state', 'BEGIN; SELECT 1/0', 'ROLLBACK'],
              [
                'sql-xml-xpath',
                'SELECT xpath(\'/root/item/@id\', xmlparse(document \'<root><item id="a">one</item><item id="b">two</item></root>\'))::text[] AS ids',
              ],
            ];
            for (const [id, sql, cleanup] of simpleChecks) {
              const out = await assertDiffQuery(refClient, candClient, sql, CASE_WIRE, id);
              trace.push(`${id}:${JSON.stringify(canonicalizeOutcome(out, { ordered: true }))}`);
              if (cleanup) {
                await refClient.query(cleanup);
                await candClient.query(cleanup);
              }
            }

            const extBind = {
              sql: 'SELECT $1::int + $2::int AS total, $3::text AS label',
              stmtName: 'stmt_bind',
              portalName: 'portal_bind',
              paramOids: [23, 23, 25],
              params: ['19', '23', 'pg19'],
              describeStatement: true,
              closeAfter: true,
            };
            const extRes = compareOutcomes(await refClient.extendedQuery(extBind), await candClient.extendedQuery(extBind), {
              ordered: true,
              checkProtocolEvents: true,
            });
            if (extRes) throw new MismatchError(`Extended query mismatch: ${extRes}`, { caseId: CASE_WIRE, phaseId: 'extended' });

            await assertDiffQuery(refClient, candClient, 'CREATE TEMP TABLE wire_nodata (id INT)', CASE_WIRE, 'nodata-setup');
            const noDataOpts = {
              sql: 'INSERT INTO wire_nodata VALUES ($1::int)',
              stmtName: 'stmt_nodata',
              portalName: 'portal_nodata',
              paramOids: [23],
              params: ['7'],
              describeStatement: true,
              closeAfter: true,
            };
            const [refNoData, candNoData] = [
              await refClient.extendedQuery(noDataOpts),
              await candClient.extendedQuery(noDataOpts),
            ];
            const noDataDiff = compareOutcomes(refNoData, candNoData, { ordered: true, checkProtocolEvents: true });
            if (noDataDiff || !candNoData.protocolEvents?.includes('NoData')) {
              throw new MismatchError(`Extended NoData/ParameterDescription mismatch: ${noDataDiff ?? 'missing NoData'}`, {
                caseId: CASE_WIRE,
                phaseId: 'extended-nodata',
              });
            }

            const portalOpts = {
              sql: 'SELECT g AS n FROM generate_series(1, 5) AS g ORDER BY g',
              stmtName: 'stmt_susp',
              portalName: 'portal_susp',
              maxRows: 2,
              closeAfter: false,
            };
            const suspDiff = compareOutcomes(
              await refClient.extendedQuery(portalOpts),
              await candClient.extendedQuery(portalOpts),
              { ordered: true, checkProtocolEvents: true },
            );
            if (suspDiff) throw new MismatchError(`Portal suspend mismatch: ${suspDiff}`, { caseId: CASE_WIRE, phaseId: 'portal-suspend' });
            const resumeDiff = compareOutcomes(
              await refClient.executePortal(portalOpts.portalName, 0, { closePortal: true, closeStmt: portalOpts.stmtName }),
              await candClient.executePortal(portalOpts.portalName, 0, { closePortal: true, closeStmt: portalOpts.stmtName }),
              { ordered: true, checkProtocolEvents: true },
            );
            if (resumeDiff) throw new MismatchError(`Portal resume mismatch: ${resumeDiff}`, { caseId: CASE_WIRE, phaseId: 'portal-resume' });
            trace.push('extended+portal:ok');

            const binOpts = {
              sql: 'SELECT $1::bool AS b, ($2::int2 + 1)::int2 AS n16, ($3::int4 + 5) AS n32, ($4::int8 * 2) AS n64, $5::float4 AS f32, $6::float8 AS f64, $7::text AS txt, $8::bytea AS raw, $9::uuid AS uid, $10::date AS dt, $11::jsonb AS jb',
              stmtName: 'stmt_bin',
              portalName: 'portal_bin',
              paramOids: [16, 21, 23, 20, 700, 701, 25, 17, 2950, 1082, 3802],
              params: [
                Buffer.from([1]),
                bufOf(2, b => b.writeInt16BE(41, 0)),
                bufOf(4, b => b.writeInt32BE(37, 0)),
                bufOf(8, b => b.writeBigInt64BE(1000000000000n, 0)),
                bufOf(4, b => b.writeFloatBE(1.5, 0)),
                bufOf(8, b => b.writeDoubleBE(-2.25, 0)),
                Buffer.from('pg19-binary', 'utf8'),
                Buffer.from([0xde, 0xad, 0xbe, 0xef]),
                Buffer.from('0123456789abcdef0123456789abcdef', 'hex'),
                bufOf(4, b => b.writeInt32BE(9500, 0)),
                Buffer.concat([Buffer.from([1]), Buffer.from('{"pg":19}', 'utf8')]),
              ],
              paramFormats: Array.from({ length: 11 }, () => 1),
              resultFormats: Array.from({ length: 11 }, () => 1),
              closeAfter: true,
            };
            const [refBin, candBin] = [await refClient.extendedQuery(binOpts), await candClient.extendedQuery(binOpts)];
            const binDiff = compareOutcomes(refBin, candBin, { ordered: true, checkProtocolEvents: true });
            if (binDiff) throw new MismatchError(`Binary format query mismatch: ${binDiff}`, { caseId: CASE_WIRE, phaseId: 'binary-codecs' });
            trace.push(`binary:${JSON.stringify(canonicalizeOutcome(candBin, { ordered: true }))}`);

            await assertDiffQuery(refClient, candClient, 'CREATE TEMP TABLE wire_copy (id INT, val TEXT)', CASE_WIRE, 'copy-setup');
            await assertDiffQuery(refClient, candClient, 'COPY wire_copy (id, val) FROM STDIN', CASE_WIRE, 'copy-in', {
              ordered: true,
              copyInData: '1\talpha\n2\tbeta\n3\t\\N\n',
            });
            const copyOut = await assertDiffQuery(
              refClient,
              candClient,
              'COPY (SELECT id, val FROM wire_copy ORDER BY id) TO STDOUT',
              CASE_WIRE,
              'copy-out',
            );
            const copyFail = await assertDiffQuery(refClient, candClient, 'COPY wire_copy (id, val) FROM STDIN', CASE_WIRE, 'copy-fail', {
              ordered: true,
              copyFailReason: 'client-cancelled',
            });
            if (copyFail.ok || copyFail.error?.sqlstate !== '57014') {
              throw new MismatchError(`CopyFail expected 57014, got ${copyFail.error?.sqlstate}`, {
                caseId: CASE_WIRE,
                phaseId: 'copy-fail',
              });
            }
            trace.push(`copy:${JSON.stringify(canonicalizeOutcome(copyOut, { ordered: true }))}:fail=57014`);

            await refListener.query('LISTEN raa_pg_channel');
            await candListener.query('LISTEN raa_pg_channel');
            await refClient.query("NOTIFY raa_pg_channel, 'sync-event-19'");
            await candClient.query("NOTIFY raa_pg_channel, 'sync-event-19'");
            const poll = await assertDiffQuery(refListener, candListener, 'SELECT 1', CASE_WIRE, 'listen-notify');
            if (!poll.notifications.some(n => n.channel === 'raa_pg_channel' && n.payload === 'sync-event-19')) {
              throw new MismatchError('LISTEN/NOTIFY missing payload sync-event-19', { caseId: CASE_WIRE, phaseId: 'listen-notify' });
            }

            const refSleep = refClient.query('SELECT pg_sleep(10)');
            const candSleep = candClient.query('SELECT pg_sleep(10)');
            await Promise.all([waitForActiveSleep(refListener, 5000), waitForActiveSleep(candListener, 5000)]);
            await Promise.all([refClient.sendCancel(), candClient.sendCancel()]);
            const [refCancelled, candCancelled] = await Promise.all([refSleep, candSleep]);
            const cancelDiff = compareOutcomes(refCancelled, candCancelled, { ordered: true });
            if (cancelDiff || candCancelled.ok || candCancelled.error?.sqlstate !== '57014') {
              throw new MismatchError(`CancelRequest mismatch: ${cancelDiff ?? candCancelled.error?.sqlstate}`, {
                caseId: CASE_WIRE,
                phaseId: 'cancel-request',
              });
            }

            await Promise.all([refClient.query("SET statement_timeout = '150ms'"), candClient.query("SET statement_timeout = '150ms'")]);
            const [refTo, candTo] = await Promise.all([refClient.query('SELECT pg_sleep(5)'), candClient.query('SELECT pg_sleep(5)')]);
            await Promise.all([refClient.query('RESET statement_timeout'), candClient.query('RESET statement_timeout')]);
            const toDiff = compareOutcomes(refTo, candTo, { ordered: true });
            if (toDiff || candTo.ok || candTo.error?.sqlstate !== '57014') {
              throw new MismatchError(`statement_timeout mismatch: ${toDiff ?? candTo.error?.sqlstate}`, {
                caseId: CASE_WIRE,
                phaseId: 'statement-timeout',
              });
            }

            for (const stmt of [
              'CREATE TEMP TABLE plan_a (id INT PRIMARY KEY, grp TEXT, val INT)',
              'CREATE TEMP TABLE plan_b (id INT PRIMARY KEY, a_id INT, w INT)',
              "INSERT INTO plan_a SELECT g, 'g' || (g % 4), g * 3 FROM generate_series(1, 40) g",
              'INSERT INTO plan_b SELECT g, (g % 40) + 1, g FROM generate_series(1, 60) g',
              'CREATE INDEX plan_b_a_idx ON plan_b (a_id)',
            ]) {
              await assertDiffQuery(refClient, candClient, stmt, CASE_WIRE, 'plan-toggle-setup', { checkTags: false });
            }
            const joinSql =
              'SELECT a.grp, count(*)::int AS c, sum(a.val + b.w)::int AS s FROM plan_a a LEFT JOIN plan_b b ON a.id = b.a_id GROUP BY a.grp ORDER BY a.grp';
            const basePlanOut = await assertDiffQuery(refClient, candClient, joinSql, CASE_WIRE, 'plan-toggle-base');
            for (const [toggleName, toggleSql, forbiddenNodes] of PLAN_TOGGLES) {
              await candClient.query('BEGIN');
              try {
                await candClient.query(toggleSql);
                const forced = await candClient.query(joinSql);
                const diff = compareOutcomes(basePlanOut, forced, { ordered: true });
                if (diff) {
                  throw new MismatchError(`Plan-toggle ${toggleName} mismatch: ${diff}`, {
                    caseId: CASE_WIRE,
                    phaseId: `plan-toggle-${toggleName}`,
                  });
                }
                if (forbiddenNodes.length > 0) {
                  const exp = await candClient.query(`EXPLAIN (FORMAT JSON) ${joinSql}`);
                  const nodeTypes = new Set<string>();
                  const expJson = exp.results[0]?.rows[0]?.[0] ?? '';
                  if (exp.ok && expJson) {
                    try {
                      collectPlanNodeTypes(JSON.parse(expJson), nodeTypes);
                    } catch {
                      nodeTypes.clear();
                    }
                  }
                  const hit = forbiddenNodes.find(n => nodeTypes.has(n));
                  if (!exp.ok || hit) {
                    throw new MismatchError(
                      `Plan-toggle ${toggleName} did not disable ${hit ?? forbiddenNodes.join('/')} in EXPLAIN: ${expJson.slice(0, 300)}`,
                      { caseId: CASE_WIRE, phaseId: `plan-toggle-${toggleName}-explain` },
                    );
                  }
                }
              } finally {
                await candClient.query('ROLLBACK');
              }
            }

            const fuzzClient = await candServer.openClient();
            try {
              const malformed = await fuzzClient.sendMalformedFrame(Buffer.from('517fffffff00', 'hex'), 3000);
              if (!malformed.rejected) {
                throw new MismatchError('Oversized mid-session wire frame was not rejected', {
                  caseId: CASE_WIRE,
                  phaseId: 'malformed-session-frame',
                });
              }
            } finally {
              fuzzClient.close();
            }
            await assertDiffQuery(refClient, candClient, 'SELECT 1 AS still_alive', CASE_WIRE, 'post-malformed-alive');
            trace.push('cancel+timeout+plan-toggles+malformed-frame:ok');

            return {
              detail: 'differential wire v3, Unix socket, simple/extended/resume, 11 binary codecs, COPY/CopyFail, LISTEN/NOTIFY, CancelRequest, statement_timeout, SQL/XML, and 6 plan toggles matched',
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
    id: CASE_AUTH,
    category: 'wire-protocol-and-auth',
    unit: 'auth',
    description: 'Differential SCRAM-SHA-256, MD5, password, and Unix peer authentication with strict SQLSTATE rejection parity',
    async run(ctx) {
      const secret = 'raa-pg19-auth-secret';
      const trace: string[] = [];
      for (const method of ['scram-sha-256', 'md5', 'password'] as const) {
        const pwfile = join(ctx.workDir, `auth-${method}.pw`);
        await writeFile(pwfile, `${secret}\n`, { mode: 0o600 });
        const initArgs = ['--username=postgres', `--auth=${method}`, '--encoding=UTF8', '--locale=C', `--pwfile=${pwfile}`];
        const refServer = new ManagedPgServer({
          role: 'reference',
          postgresBin: ctx.reference.postgres,
          initdbBin: ctx.reference.initdb,
          pgdata: join(ctx.workDir, `ref-auth-${method}-data`),
          exec: ctx.exec,
          password: secret,
          timeoutMs: ctx.queryTimeoutMs,
        });
        const candServer = new ManagedPgServer({
          role: 'candidate',
          postgresBin: ctx.candidate.postgres,
          initdbBin: ctx.candidate.initdb,
          pgdata: join(ctx.workDir, `cand-auth-${method}-data`),
          exec: ctx.exec,
          password: secret,
          timeoutMs: ctx.queryTimeoutMs,
        });
        try {
          refServer.initCluster(initArgs);
          candServer.initCluster(initArgs);
          await Promise.all([refServer.start(), candServer.start()]);
          const [refOk, candOk] = await Promise.all([
            refServer.openClient({ password: secret }),
            candServer.openClient({ password: secret }),
          ]);
          try {
            await assertDiffQuery(refOk, candOk, 'SELECT 1 AS auth_ok', CASE_AUTH, `${method}-accept`);
          } finally {
            refOk.close();
            candOk.close();
          }
          let refSqlstate = '';
          let candSqlstate = '';
          try {
            const badRef = await refServer.openClient({ password: `${secret}-wrong` });
            badRef.close();
          } catch (err) {
            if (err instanceof PgStartupError) refSqlstate = err.pgError.sqlstate;
          }
          try {
            const badCand = await candServer.openClient({ password: `${secret}-wrong` });
            badCand.close();
          } catch (err) {
            if (err instanceof PgStartupError) candSqlstate = err.pgError.sqlstate;
          }
          if (refSqlstate !== '28P01' || candSqlstate !== '28P01') {
            throw new MismatchError(`${method} wrong-password SQLSTATE mismatch: ref="${refSqlstate}" vs cand="${candSqlstate}"`, {
              caseId: CASE_AUTH,
              phaseId: `${method}-reject`,
            });
          }
          trace.push(`${method}:ok:28P01`);
        } finally {
          await candServer.stop();
          await refServer.stop();
        }
      }

      const peerSockDir = join(ctx.workDir, 'up');
      const enablePeer = process.platform !== 'win32' && join(peerSockDir, '.s.PGSQL.65535').length < 100;
      if (enablePeer) {
        const osUser = userInfo().username;
        await mkdir(peerSockDir, { recursive: true, mode: 0o700 });
        const peerServer = new ManagedPgServer({
          role: 'candidate',
          postgresBin: ctx.candidate.postgres,
          initdbBin: ctx.candidate.initdb,
          pgdata: join(ctx.workDir, 'cand-auth-peer-data'),
          socketDir: peerSockDir,
          exec: ctx.exec,
          timeoutMs: ctx.queryTimeoutMs,
        });
        try {
          peerServer.initCluster([`--username=${osUser}`, '--auth-local=peer', '--auth-host=trust', '--encoding=UTF8', '--locale=C']);
          await peerServer.start();
          const peerOk = await peerServer.openClient({ useUnixSocket: true, user: osUser, database: 'postgres' });
          try {
            const res = await peerOk.query('SELECT current_user::text');
            if (!res.ok || res.results[0]?.rows[0]?.[0] !== osUser) {
              throw new MismatchError(`peer auth returned unexpected user: ${JSON.stringify(res.results[0]?.rows)}`, {
                caseId: CASE_AUTH,
                phaseId: 'peer-accept',
              });
            }
          } finally {
            peerOk.close();
          }
          let peerRejected = false;
          try {
            const badPeer = await peerServer.openClient({ useUnixSocket: true, user: 'wrong_peer_user', database: 'postgres' });
            badPeer.close();
          } catch (err) {
            peerRejected = err instanceof PgStartupError && err.pgError.sqlstate === '28000';
          }
          if (!peerRejected) {
            throw new MismatchError('peer auth did not reject mismatched username with SQLSTATE 28000', {
              caseId: CASE_AUTH,
              phaseId: 'peer-reject',
            });
          }
          trace.push('peer:ok:28000');
        } finally {
          await peerServer.stop();
        }
      }

      return {
        detail: `differential SCRAM-SHA-256, MD5, password${enablePeer ? ', and Unix peer' : ''} auth matched`,
        digest: sha256(trace.join('\n')),
      };
    },
  },
  {
    id: CASE_TLS,
    category: 'wire-protocol-and-auth',
    unit: 'tls',
    description: 'Differential SSLRequest, CA-verified TLS 1.2 & TLS 1.3 with SCRAM-SHA-256-PLUS channel binding, mTLS cert auth + pg_ident.conf, pg_stat_ssl, and hostnossl enforcement',
    async run(ctx) {
      const caKey = join(ctx.workDir, 'ca.key');
      const caCert = join(ctx.workDir, 'ca.crt');
      const srvKey = join(ctx.workDir, 'server.key');
      const srvCsr = join(ctx.workDir, 'server.csr');
      const srvCert = join(ctx.workDir, 'server.crt');
      const srvExt = join(ctx.workDir, 'server.ext');
      const cliKey = join(ctx.workDir, 'client.key');
      const cliCsr = join(ctx.workDir, 'client.csr');
      const cliCert = join(ctx.workDir, 'client.crt');

      runOpenssl(
        ctx.exec,
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caCert, '-days', '1', '-subj', '/CN=raa-pg19-ca'],
        'generate CA cert',
      );
      await writeFile(srvExt, 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n', 'utf8');
      runOpenssl(ctx.exec, ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', srvKey, '-out', srvCsr, '-subj', '/CN=127.0.0.1'], 'generate server CSR');
      runOpenssl(
        ctx.exec,
        ['x509', '-req', '-in', srvCsr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', srvCert, '-days', '1', '-extfile', srvExt],
        'sign server cert',
      );
      runOpenssl(ctx.exec, ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', cliKey, '-out', cliCsr, '-subj', '/CN=pg_mtls_client'], 'generate client CSR');
      runOpenssl(
        ctx.exec,
        ['x509', '-req', '-in', cliCsr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', cliCert, '-days', '1'],
        'sign client cert',
      );
      await Promise.all([
        chmod(srvKey, 0o600),
        chmod(cliKey, 0o600),
        chmod(caCert, 0o644),
        chmod(srvCert, 0o644),
        chmod(cliCert, 0o644),
      ]);
      const [caPem, cliKeyPem, cliCertPem] = await Promise.all([
        readFile(caCert, 'utf8'),
        readFile(cliKey, 'utf8'),
        readFile(cliCert, 'utf8'),
      ]);
      const secret = 'raa-pg19-tls-secret';
      const pwfile = join(ctx.workDir, 'tls.pw');
      await writeFile(pwfile, `${secret}\n`, { mode: 0o600 });
      const hba = [
        'hostnossl all all 127.0.0.1/32 reject',
        'hostssl all cert_user 127.0.0.1/32 cert map=raa_map',
        'hostssl all all 127.0.0.1/32 scram-sha-256',
      ].join('\n') + '\n';
      const ident = 'raa_map pg_mtls_client cert_user\n';
      const extraArgs = ['-c', 'ssl=on', '-c', `ssl_ca_file=${caCert}`, '-c', `ssl_cert_file=${srvCert}`, '-c', `ssl_key_file=${srvKey}`];
      const initArgs = ['--username=postgres', '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C', `--pwfile=${pwfile}`];
      const common = {
        exec: ctx.exec,
        password: secret,
        readySsl: true,
        readyTlsOptions: { ca: caPem, rejectUnauthorized: true },
        extraArgs,
        timeoutMs: ctx.queryTimeoutMs,
      };
      const refServer = new ManagedPgServer({
        ...common,
        role: 'reference',
        postgresBin: ctx.reference.postgres,
        initdbBin: ctx.reference.initdb,
        pgdata: join(ctx.workDir, 'ref-tls-data'),
      });
      const candServer = new ManagedPgServer({
        ...common,
        role: 'candidate',
        postgresBin: ctx.candidate.postgres,
        initdbBin: ctx.candidate.initdb,
        pgdata: join(ctx.workDir, 'cand-tls-data'),
      });
      try {
        refServer.initCluster(initArgs);
        candServer.initCluster(initArgs);
        await Promise.all([
          writeFile(join(refServer.pgdata, 'pg_hba.conf'), hba, 'utf8'),
          writeFile(join(candServer.pgdata, 'pg_hba.conf'), hba, 'utf8'),
          writeFile(join(refServer.pgdata, 'pg_ident.conf'), ident, 'utf8'),
          writeFile(join(candServer.pgdata, 'pg_ident.conf'), ident, 'utf8'),
        ]);
        await Promise.all([refServer.start(), candServer.start()]);

        const [rp, cp] = await Promise.all([
          probeRawRequest(refServer.endpoint(), encodeInt32Request(PG_SSL_REQUEST), 3000),
          probeRawRequest(candServer.endpoint(), encodeInt32Request(PG_SSL_REQUEST), 3000),
        ]);
        if (String.fromCharCode(rp.data[0] ?? 0) !== 'S' || String.fromCharCode(cp.data[0] ?? 0) !== 'S') {
          throw new MismatchError('TLS SSLRequest did not return S', { caseId: CASE_TLS, phaseId: 'ssl-request' });
        }
        let plainRejected = false;
        try {
          const p = await candServer.openClient({ ssl: false });
          p.close();
        } catch (err) {
          plainRejected = err instanceof PgStartupError && err.pgError.sqlstate === '28000';
        }
        if (!plainRejected) {
          throw new MismatchError('pg_hba.conf hostnossl reject did not return SQLSTATE 28000', {
            caseId: CASE_TLS,
            phaseId: 'hostnossl-reject',
          });
        }

        const trace: string[] = ['ssl-request:S', 'hostnossl:28000'];
        for (const version of ['TLSv1.2', 'TLSv1.3'] as const) {
          const tlsOptions = { ca: caPem, rejectUnauthorized: true, minVersion: version, maxVersion: version };
          const [rc, cc] = await Promise.all([
            refServer.openClient({ ssl: true, channelBinding: 'require', tlsOptions }),
            candServer.openClient({ ssl: true, channelBinding: 'require', tlsOptions }),
          ]);
          try {
            if (version === 'TLSv1.2') {
              await assertDiffQuery(rc, cc, 'CREATE ROLE cert_user LOGIN', CASE_TLS, 'create-cert-role');
            }
            const out = await assertDiffQuery(
              rc,
              cc,
              `SELECT 19 AS pg_tls, '${version}'::text AS ver, ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()`,
              CASE_TLS,
              `tls-query-${version}`,
            );
            trace.push(`${version}+scram-plus:${JSON.stringify(canonicalizeOutcome(out, { ordered: true }))}`);
          } finally {
            rc.close();
            cc.close();
          }
        }

        const mtlsOptions = { ca: caPem, key: cliKeyPem, cert: cliCertPem, rejectUnauthorized: true };
        const [refMtls, candMtls] = await Promise.all([
          refServer.openClient({ user: 'cert_user', ssl: true, tlsOptions: mtlsOptions }),
          candServer.openClient({ user: 'cert_user', ssl: true, tlsOptions: mtlsOptions }),
        ]);
        try {
          const certOut = await assertDiffQuery(
            refMtls,
            candMtls,
            'SELECT current_user::text AS usr, ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()',
            CASE_TLS,
            'mtls-cert-ident',
          );
          trace.push(`mtls-cert-ident:${JSON.stringify(canonicalizeOutcome(certOut, { ordered: true }))}`);
        } finally {
          refMtls.close();
          candMtls.close();
        }
        let noClientCertRejected = false;
        try {
          const badMtls = await candServer.openClient({ user: 'cert_user', ssl: true, tlsOptions: { ca: caPem, rejectUnauthorized: true } });
          badMtls.close();
        } catch (err) {
          noClientCertRejected = err instanceof PgStartupError && err.pgError.sqlstate === '28000';
        }
        if (!noClientCertRejected) {
          throw new MismatchError('cert auth without client certificate did not return SQLSTATE 28000', {
            caseId: CASE_TLS,
            phaseId: 'mtls-cert-reject',
          });
        }
        trace.push('mtls-cert-reject:28000');

        return {
          detail: 'differential SSLRequest, hostnossl reject (28000), TLS 1.2 & 1.3 + SCRAM-SHA-256-PLUS channel binding, and mTLS cert auth + pg_ident.conf matched',
          digest: sha256(trace.join('\n')),
        };
      } finally {
        await candServer.stop();
        await refServer.stop();
      }
    },
  },
]);
