import { spawn } from 'node:child_process';
import { appendFile, cp, mkdir, open, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { MismatchError, SetupError } from '../errors.ts';
import { PgWireClient, canonicalizeOutcome } from '../pgwire.ts';
import { PINNED_REFERENCE } from '../reference.ts';
import { ManagedPgServer } from '../server.ts';
import type { ExecFn, Scenario, ScenarioContext } from '../types.ts';
import { allocateFreePort, asUtf8, delay, sha256 } from '../util.ts';
import { mustExec, mustQuery, runPsqlInput, runSqlFile, suitePath, withCandidateServer, withPairedServers } from './helpers.ts';

function collectPlanIndexNames(node: unknown, out: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectPlanIndexNames(item, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj['Index Name'] === 'string') out.add(obj['Index Name']);
  if (obj.Plan) collectPlanIndexNames(obj.Plan, out);
  if (Array.isArray(obj.Plans)) collectPlanIndexNames(obj.Plans, out);
}

function readProcessRssKb(pid: number, exec: ExecFn): number | null {
  if (process.platform === 'win32') return null;
  const res = exec('ps', ['-o', 'rss=', '-p', String(pid)], { timeoutMs: 5000, isSetup: true });
  if (res.status !== 0) return null;
  const kb = Number.parseInt(asUtf8(res.stdout).trim(), 10);
  return Number.isFinite(kb) && kb > 0 ? kb : null;
}

async function runWorkloadWithMultiXact(
  server: ManagedPgServer,
  workloadSql: string,
  role: 'reference' | 'candidate',
  phaseId: string,
): Promise<void> {
  const client = await server.openClient();
  try {
    for (const item of await runSqlFile(client, workloadSql)) {
      if (!item.ok) {
        const msg = `${role} PGDATA workload failed: [${item.error?.sqlstate}] ${item.error?.message}`;
        if (role === 'reference') throw new SetupError(msg);
        throw new MismatchError(msg, { caseId: 'storage-pgdata-wal-bidirectional', phaseId });
      }
    }
  } finally {
    client.close();
  }
  const [mx1, mx2] = await Promise.all([server.openClient(), server.openClient()]);
  try {
    await Promise.all([mx1.query('BEGIN'), mx2.query('BEGIN')]);
    await mustQuery(mx1, 'SELECT id FROM pgdata_items WHERE id = 1 FOR SHARE', 'storage-pgdata-wal-bidirectional', phaseId, role);
    await mustQuery(mx2, 'SELECT id FROM pgdata_items WHERE id = 1 FOR SHARE', 'storage-pgdata-wal-bidirectional', phaseId, role);
    await Promise.all([mx1.query('COMMIT'), mx2.query('COMMIT')]);
  } finally {
    mx1.close();
    mx2.close();
  }
}

async function verifyClusterState(
  server: ManagedPgServer,
  verifySql: string,
  phaseId: string,
  runAmcheck: boolean,
): Promise<unknown> {
  const client = await server.openClient();
  try {
    const results = await runSqlFile(client, verifySql);
    for (const item of results) {
      if (!item.ok) {
        throw new MismatchError(`PGDATA verify query failed in ${phaseId}: [${item.error?.sqlstate}] ${item.error?.message}`, {
          caseId: 'storage-pgdata-wal-bidirectional',
          phaseId,
        });
      }
    }
    const ctrlRows = results[results.length - 1]?.results[0]?.rows ?? [];
    if (
      !ctrlRows.length ||
      Number(ctrlRows[0][0]) !== PINNED_REFERENCE.pgControlVersion ||
      Number(ctrlRows[0][1]) !== PINNED_REFERENCE.catalogVersionNo
    ) {
      throw new MismatchError(
        `PGDATA control/catalog version mismatch in ${phaseId}: got ${JSON.stringify(ctrlRows)}`,
        { caseId: 'storage-pgdata-wal-bidirectional', phaseId },
      );
    }
    for (const [amName, expectedIndex, sql] of [
      ['btree', 'pgdata_items_code_idx', "EXPLAIN (FORMAT JSON) SELECT count(*)::int FROM pgdata_items WHERE code = 'beta-v2'"],
      ['hash', 'pgdata_items_hash_idx', "EXPLAIN (FORMAT JSON) SELECT count(*)::int FROM pgdata_items WHERE code_hash = 'hash-gamma-post-ckpt'"],
      ['gin', 'pgdata_items_tags_gin', "EXPLAIN (FORMAT JSON) SELECT count(*)::int FROM pgdata_items WHERE tags @> ARRAY['toast']"],
      ['gist', 'pgdata_items_loc_gist', 'EXPLAIN (FORMAT JSON) SELECT count(*)::int FROM pgdata_items WHERE loc <@ box(point(0.0, 0.0), point(12.0, 12.0))'],
      ['spgist', 'pgdata_items_loc2_spgist', 'EXPLAIN (FORMAT JSON) SELECT count(*)::int FROM pgdata_items WHERE loc2 <@ box(point(0.0, 0.0), point(12.0, 12.0))'],
      ['brin', 'pgdata_items_brin_idx', 'EXPLAIN (FORMAT JSON) SELECT count(*)::int FROM pgdata_items WHERE brin_key >= 300'],
    ] as const) {
      const planRes = await client.query(sql);
      const planJson = planRes.results[0]?.rows[0]?.[0] ?? '';
      const usedIndexes = new Set<string>();
      if (planRes.ok && planJson) {
        try {
          collectPlanIndexNames(JSON.parse(planJson), usedIndexes);
        } catch {
          usedIndexes.clear();
        }
      }
      if (!planRes.ok || !usedIndexes.has(expectedIndex)) {
        throw new MismatchError(
          `Expected ${amName} index ${expectedIndex} in ${phaseId}, observed [${[...usedIndexes].join(', ')}] in: ${planJson.slice(0, 300)}`,
          {
            caseId: 'storage-pgdata-wal-bidirectional',
            phaseId: `${phaseId}-plan-${amName}`,
          },
        );
      }
    }
    if (runAmcheck) {
      const ext = await client.query('CREATE EXTENSION IF NOT EXISTS amcheck');
      if (!ext.ok) {
        if (ext.error?.sqlstate === '0A000' || ext.error?.sqlstate === '58P01') {
          throw new SetupError(`Reference PostgreSQL 19.0 missing contrib/amcheck: ${ext.error.message}`);
        }
        throw new MismatchError(`CREATE EXTENSION amcheck failed: ${ext.error?.message}`, {
          caseId: 'storage-pgdata-wal-bidirectional',
          phaseId: `${phaseId}-amcheck`,
        });
      }
      const toastLookup = await client.query(
        "SELECT reltoastrelid::regclass::text FROM pg_class WHERE relname = 'pgdata_items' AND reltoastrelid <> 0",
      );
      const relations = ['pgdata_items', ...(toastLookup.results[0]?.rows[0]?.[0] ? [toastLookup.results[0].rows[0][0]] : [])];
      for (const rel of relations) {
        const chk = await client.query(`SELECT count(*)::int FROM verify_heapam('${rel}')`);
        if (!chk.ok || chk.results[0]?.rows[0]?.[0] !== '0') {
          throw new MismatchError(`amcheck verify_heapam(${rel}) failed in ${phaseId}: ${chk.error?.message ?? JSON.stringify(chk.results[0]?.rows)}`, {
            caseId: 'storage-pgdata-wal-bidirectional',
            phaseId: `${phaseId}-amcheck`,
          });
        }
      }
      for (const idx of ['pgdata_items_pkey', 'pgdata_items_code_idx']) {
        await mustQuery(client, `SELECT bt_index_check('${idx}')`, 'storage-pgdata-wal-bidirectional', `${phaseId}-amcheck`);
      }
    }
    return results.map(item => canonicalizeOutcome(item, { ordered: true }));
  } finally {
    client.close();
  }
}

const CLEAN_WAL_END_PATTERN = /invalid record length at [0-9A-Fa-f]+\/[0-9A-Fa-f]+: expected at least \d+, got 0|could not find a valid record after/i;

export function parseWalDumpRecords(stdout: string): string[] {
  return stdout
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('rmgr:'))
    .map(line => {
      const rmgr = /^rmgr:\s*([^\s]+)/.exec(line)?.[1] ?? '';
      const len = /\blen\s*\(rec\/tot\):\s*([^,]+)/.exec(line)?.[1]?.trim() ?? '';
      const lsn = /\blsn:\s*([^,]+)/.exec(line)?.[1]?.trim() ?? '';
      return `${rmgr}|${lsn}|${len}`;
    });
}

async function dumpWalRecords(
  waldumpBin: string,
  pgdata: string,
  exec: ExecFn,
  timeoutMs: number,
  caseId: string,
  phaseId: string,
): Promise<string[]> {
  const walDir = join(pgdata, 'pg_wal');
  const segments = (await readdir(walDir)).filter(name => /^[0-9A-F]{24}$/.test(name)).sort().map(n => join(walDir, n));
  if (segments.length === 0) throw new MismatchError(`No WAL segment files found in ${walDir}`, { caseId, phaseId });
  const args = segments.length > 1 ? ['-p', walDir, segments[0], segments[segments.length - 1]] : ['-p', walDir, segments[0]];
  const res = exec(waldumpBin, args, { timeoutMs });
  const stdout = asUtf8(res.stdout);
  const stderr = asUtf8(res.stderr);
  const records = parseWalDumpRecords(stdout);
  if (res.status !== 0 && !(records.length > 0 && CLEAN_WAL_END_PATTERN.test(stderr))) {
    throw new MismatchError(`${waldumpBin} failed in ${phaseId} (exit ${res.status}): ${stderr.trim()}`, { caseId, phaseId });
  }
  if (records.length === 0) throw new MismatchError(`pg_waldump returned 0 records in ${walDir}`, { caseId, phaseId });
  return records;
}

function parseControlFields(output: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of output.split('\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return fields;
}

function parsePgbenchTps(output: string): number {
  const match = /\btps\s*=\s*([0-9]+(?:\.[0-9]+)?)/.exec(output);
  return match ? Number(match[1]) : 0;
}

async function assertTpcbInvariants(
  server: ManagedPgServer,
  expectedAccounts: number,
  minHistory: number,
  caseId: string,
  phaseId: string,
  extraContext = '',
): Promise<number> {
  const client = await server.openClient();
  try {
    const check = await mustQuery(
      client,
      [
        'SELECT',
        '(SELECT count(*)::int FROM pgbench_accounts),',
        '(SELECT count(*)::int FROM pgbench_history),',
        '((SELECT sum(abalance) FROM pgbench_accounts) = (SELECT COALESCE(sum(delta), 0) FROM pgbench_history)),',
        '((SELECT sum(bbalance) FROM pgbench_branches) = (SELECT COALESCE(sum(delta), 0) FROM pgbench_history)),',
        '((SELECT sum(tbalance) FROM pgbench_tellers) = (SELECT COALESCE(sum(delta), 0) FROM pgbench_history))',
      ].join(' '),
      caseId,
      phaseId,
    );
    const row = check.results[0]?.rows[0];
    const histCount = Number(row?.[1] ?? '0');
    if (!row || row[0] !== String(expectedAccounts) || !(histCount >= minHistory) || row[2] !== 't' || row[3] !== 't' || row[4] !== 't') {
      throw new MismatchError(
        `TPC-B invariant failed (${phaseId}): acct=${row?.[0]} hist=${row?.[1]} (min=${minHistory}) balances=${row?.[2]},${row?.[3]},${row?.[4]}${extraContext}`,
        { caseId, phaseId },
      );
    }
    return histCount;
  } finally {
    client.close();
  }
}

async function waitForRows(
  client: PgWireClient,
  sql: string,
  expected: ReadonlyArray<ReadonlyArray<string | null>>,
  timeoutMs: number,
  caseId: string,
  phaseId: string,
): Promise<Array<Array<string | null>>> {
  const deadline = Date.now() + timeoutMs;
  let rows: Array<Array<string | null>> = [];
  while (Date.now() < deadline) {
    const res = await client.query(sql);
    if (res.ok) {
      rows = res.results[0]?.rows ?? [];
      if (JSON.stringify(rows) === JSON.stringify(expected)) return rows;
    }
    await delay(100);
  }
  throw new MismatchError(`Timed out waiting for ${phaseId}: got ${JSON.stringify(rows)}, expected ${JSON.stringify(expected)}`, {
    caseId,
    phaseId,
  });
}

async function runPgdataHandoff(
  ctx: ScenarioContext,
  direction: 'c-to-rust' | 'rust-to-c',
  mode: 'clean' | 'sigkill',
  workloadSql: string,
  verifySql: string,
  walCompression: 'off' | 'pglz' | 'lz4' | 'zstd' = 'off',
): Promise<{ writerSnapshot?: unknown; readerSnapshot: unknown }> {
  const dir = join(ctx.workDir, `pgdata-${direction}-${mode}-${walCompression}`);
  const writerRole = direction === 'c-to-rust' ? 'reference' : 'candidate';
  const readerRole = direction === 'c-to-rust' ? 'candidate' : 'reference';
  const writerBins = writerRole === 'reference' ? ctx.reference : ctx.candidate;
  const readerBins = readerRole === 'reference' ? ctx.reference : ctx.candidate;
  const walArgs = walCompression === 'off' ? [] : ['-c', `wal_compression=${walCompression}`, '-c', 'full_page_writes=on'];
  const writer = new ManagedPgServer({
    role: writerRole,
    postgresBin: writerBins.postgres,
    initdbBin: writerBins.initdb,
    pgdata: dir,
    exec: ctx.exec,
    extraArgs: walArgs,
    timeoutMs: ctx.queryTimeoutMs,
  });
  const reader = new ManagedPgServer({
    role: readerRole,
    postgresBin: readerBins.postgres,
    initdbBin: readerBins.initdb,
    pgdata: dir,
    exec: ctx.exec,
    extraArgs: walArgs,
    timeoutMs: ctx.queryTimeoutMs,
  });
  const phase = `${direction}-${mode}-${walCompression}`;
  try {
    writer.initCluster();
    await writer.start();
    await runWorkloadWithMultiXact(writer, workloadSql, writerRole, phase);
    let writerSnapshot: unknown;
    if (mode === 'clean') {
      if (direction === 'c-to-rust') writerSnapshot = await verifyClusterState(writer, verifySql, 'c-baseline', false);
      await writer.stop();
    } else {
      const inflight = await writer.openClient();
      try {
        await inflight.query('BEGIN');
        await inflight.query(
          "INSERT INTO pgdata_items (id, code, code_hash, brin_key, payload, tags, loc, loc2) VALUES (999, 'aborted', 'hash-aborted', 999, 'discard', ARRAY['bad'], point(0, 0), point(0, 0))",
        );
        await writer.killHard();
      } finally {
        inflight.close();
      }
    }
    if (direction === 'rust-to-c') {
      const pgVersion = (await readFile(join(dir, 'PG_VERSION'), 'utf8')).trim();
      if (pgVersion !== PINNED_REFERENCE.pgMajorVersion) {
        throw new MismatchError(`Candidate PG_VERSION is "${pgVersion}", expected "${PINNED_REFERENCE.pgMajorVersion}"`, {
          caseId: 'storage-pgdata-wal-bidirectional',
          phaseId: `${phase}-pg-version`,
        });
      }
      const ctrlOut = mustExec(ctx.exec, ctx.reference.pg_controldata, ['-D', dir], {
        timeoutMs: ctx.queryTimeoutMs,
        caseId: 'storage-pgdata-wal-bidirectional',
        phaseId: `${phase}-controldata`,
      });
      if (!ctrlOut.includes(String(PINNED_REFERENCE.pgControlVersion)) || !ctrlOut.includes(String(PINNED_REFERENCE.catalogVersionNo))) {
        throw new MismatchError(`Reference pg_controldata rejected Rust PGDATA (${mode}):\n${ctrlOut}`, {
          caseId: 'storage-pgdata-wal-bidirectional',
          phaseId: `${phase}-controldata`,
        });
      }
      if (mode === 'clean') {
        mustExec(ctx.exec, ctx.reference.pg_checksums, ['--check', '-D', dir], {
          timeoutMs: ctx.queryTimeoutMs,
          caseId: 'storage-pgdata-wal-bidirectional',
          phaseId: 'rust-to-c-checksums',
        });
      }
      await dumpWalRecords(ctx.reference.pg_waldump, dir, ctx.exec, ctx.queryTimeoutMs, 'storage-pgdata-wal-bidirectional', `${phase}-waldump`);
    }
    await reader.start();
    const readerSnapshot = await verifyClusterState(reader, verifySql, phase, direction === 'rust-to-c');
    return { writerSnapshot, readerSnapshot };
  } finally {
    await reader.stop();
    await writer.stop();
  }
}

export const STORAGE_SCENARIOS: readonly Scenario[] = Object.freeze<Scenario[]>([
  {
    id: 'storage-crash-recovery-sigkill',
    category: 'storage-durability-and-pgdata',
    unit: 'durability',
    description: 'SIGKILL crash durability preserving committed batches, prepared 2PC transactions, and 0% uncommitted writes',
    async run(ctx) {
      const caseId = 'storage-crash-recovery-sigkill';
      const server = new ManagedPgServer({
        role: 'candidate',
        postgresBin: ctx.candidate.postgres,
        initdbBin: ctx.candidate.initdb,
        pgdata: join(ctx.workDir, 'crash-data'),
        exec: ctx.exec,
        extraArgs: ['-c', 'max_prepared_transactions=16'],
        timeoutMs: ctx.queryTimeoutMs,
      });
      try {
        server.initCluster();
        await server.start();
        const [writer, inflight, twoPhase] = await Promise.all([server.openClient(), server.openClient(), server.openClient()]);
        try {
          for (const sql of [
            'CREATE TABLE crash_ledger (id INT PRIMARY KEY, phase TEXT NOT NULL, amount INT NOT NULL)',
            'CREATE INDEX crash_ledger_phase_idx ON crash_ledger (phase)',
            "BEGIN; INSERT INTO crash_ledger VALUES (1, 'pre-ckpt', 100), (2, 'pre-ckpt', 200); COMMIT; CHECKPOINT",
            "BEGIN; INSERT INTO crash_ledger VALUES (3, 'post-ckpt', 300); UPDATE crash_ledger SET amount = 250 WHERE id = 2; COMMIT",
          ]) {
            await mustQuery(writer, sql, caseId, 'committed');
          }
          for (const sql of ['BEGIN', "INSERT INTO crash_ledger VALUES (4, 'prepared-2pc', 400)", "PREPARE TRANSACTION 'crash_2pc'"]) {
            await mustQuery(twoPhase, sql, caseId, 'prepare-2pc');
          }
          for (const sql of ['BEGIN', "INSERT INTO crash_ledger VALUES (99, 'uncommitted', 9999)", 'UPDATE crash_ledger SET amount = -1 WHERE id = 1']) {
            await mustQuery(inflight, sql, caseId, 'inflight');
          }
          const exit = await server.killHard();
          if (exit.signal !== 'SIGKILL') {
            throw new MismatchError(`Expected SIGKILL exit, got ${JSON.stringify(exit)}`, { caseId, phaseId: 'sigkill' });
          }
        } finally {
          writer.close();
          inflight.close();
          twoPhase.close();
        }
        await server.start();
        const verifier = await server.openClient();
        try {
          const expectedCommitted = [['1', 'pre-ckpt', '100'], ['2', 'pre-ckpt', '250'], ['3', 'post-ckpt', '300']];
          const res = await mustQuery(verifier, 'SELECT id, phase, amount FROM crash_ledger ORDER BY id', caseId, 'post-crash');
          if (JSON.stringify(res.results[0]?.rows ?? []) !== JSON.stringify(expectedCommitted)) {
            throw new MismatchError(`Crash durability violation: got ${JSON.stringify(res.results[0]?.rows)}`, { caseId, phaseId: 'post-crash' });
          }
          const prep = await mustQuery(verifier, "SELECT gid FROM pg_prepared_xacts WHERE gid = 'crash_2pc'", caseId, 'post-crash-2pc');
          if (prep.results[0]?.rows[0]?.[0] !== 'crash_2pc') {
            throw new MismatchError('Prepared transaction crash_2pc lost across SIGKILL', { caseId, phaseId: 'post-crash-2pc' });
          }
          await mustQuery(verifier, "COMMIT PREPARED 'crash_2pc'", caseId, 'commit-2pc');
          const after = await mustQuery(verifier, 'SELECT id, phase, amount FROM crash_ledger ORDER BY id', caseId, 'post-2pc');
          const expectedAll = [...expectedCommitted, ['4', 'prepared-2pc', '400']];
          if (JSON.stringify(after.results[0]?.rows ?? []) !== JSON.stringify(expectedAll)) {
            throw new MismatchError(`Post-2PC commit state mismatch: got ${JSON.stringify(after.results[0]?.rows)}`, { caseId, phaseId: 'post-2pc' });
          }
          return {
            detail: 'SIGKILL crash recovery preserved committed rows, 1 prepared 2PC txn, and discarded uncommitted writes',
            digest: sha256(JSON.stringify(expectedAll)),
          };
        } finally {
          verifier.close();
        }
      } finally {
        await server.stop();
      }
    },
  },
  {
    id: 'storage-pgdata-wal-bidirectional',
    category: 'storage-durability-and-pgdata',
    unit: 'storage',
    description: 'Bidirectional C<->Rust PGDATA/WAL clean + SIGKILL handoff, EXPLAIN index plans, pg_controldata, pg_checksums, pg_waldump, and amcheck',
    async run(ctx) {
      const workloadSql = await readFile(suitePath(ctx, 'pgdata-workload.sql'), 'utf8');
      const verifySql = await readFile(suitePath(ctx, 'pgdata-verify.sql'), 'utf8');
      const cClean = await runPgdataHandoff(ctx, 'c-to-rust', 'clean', workloadSql, verifySql);
      const expected = cClean.writerSnapshot;
      if (JSON.stringify(cClean.readerSnapshot) !== JSON.stringify(expected)) {
        throw new MismatchError('Rust Postgres reading C PGDATA (clean) diverged', {
          caseId: 'storage-pgdata-wal-bidirectional',
          phaseId: 'c-to-rust-clean',
        });
      }
      for (const [dir, mode, walComp] of [
        ['c-to-rust', 'sigkill', 'lz4'],
        ['rust-to-c', 'clean', 'pglz'],
        ['rust-to-c', 'sigkill', 'zstd'],
      ] as const) {
        const { readerSnapshot } = await runPgdataHandoff(ctx, dir, mode, workloadSql, verifySql, walComp);
        if (JSON.stringify(readerSnapshot) !== JSON.stringify(expected)) {
          throw new MismatchError(`PGDATA handoff (${dir} ${mode} wal_compression=${walComp}) diverged`, {
            caseId: 'storage-pgdata-wal-bidirectional',
            phaseId: `${dir}-${mode}-${walComp}`,
          });
        }
      }
      return {
        detail: 'bidirectional C<->Rust PGDATA/WAL (clean + SIGKILL + pglz/lz4/zstd WAL compression) + 6 index AM EXPLAIN plans + pg_controldata + pg_checksums + pg_waldump + amcheck verified',
        digest: sha256(JSON.stringify(expected)),
      };
    },
  },
  {
    id: 'storage-pg-dump-roundtrip',
    category: 'storage-durability-and-pgdata',
    unit: 'dump',
    description: 'Cross-engine pg_dump plain (psql restore) and custom binary (-Fc + pg_restore) round-trip parity',
    async run(ctx) {
      const caseId = 'storage-pg-dump-roundtrip';
      const workloadSql = await readFile(suitePath(ctx, 'pgdata-workload.sql'), 'utf8');
      const verifySql = await readFile(suitePath(ctx, 'pgdata-verify.sql'), 'utf8');
      return withPairedServers(ctx, 'pgdump', async (refServer, candServer) => {
        await runWorkloadWithMultiXact(refServer, workloadSql, 'reference', 'pgdump-setup');
        const [refEp, candEp] = [refServer.endpoint(), candServer.endpoint()];
        const refDumpSql = mustExec(ctx.exec, ctx.reference.pg_dump, ['-h', refEp.host, '-p', String(refEp.port), '-U', 'postgres', 'postgres'], {
          timeoutMs: ctx.queryTimeoutMs,
          caseId,
          phaseId: 'ref-dump',
          isSetup: true,
        });
        runPsqlInput(ctx.exec, ctx.reference.psql, candEp, refDumpSql, { timeoutMs: ctx.queryTimeoutMs, caseId, phaseId: 'psql-restore' });
        const candDumpSql = mustExec(ctx.exec, ctx.reference.pg_dump, ['-h', candEp.host, '-p', String(candEp.port), '-U', 'postgres', 'postgres'], {
          timeoutMs: ctx.queryTimeoutMs,
          caseId,
          phaseId: 'cand-dump',
        });
        const norm = (t: string) =>
          t.split('\n').filter(l => !l.startsWith('--') && !l.startsWith('\\restrict ') && !l.startsWith('\\unrestrict ')).map(l => l.trim()).filter(Boolean).join('\n');
        if (norm(refDumpSql) !== norm(candDumpSql)) {
          throw new MismatchError('pg_dump plain output from candidate differs from reference C PostgreSQL 19.0', { caseId, phaseId: 'dump-compare' });
        }
        const candDumpFromRefSql = mustExec(ctx.exec, ctx.candidate.pg_dump, ['-h', refEp.host, '-p', String(refEp.port), '-U', 'postgres', 'postgres'], {
          timeoutMs: ctx.queryTimeoutMs,
          caseId,
          phaseId: 'cand-pg_dump-on-ref',
        });
        if (norm(refDumpSql) !== norm(candDumpFromRefSql)) {
          throw new MismatchError('Candidate pg_dump output against reference server differs from reference pg_dump', {
            caseId,
            phaseId: 'cand-pg_dump-compare',
          });
        }
        const archive = join(ctx.workDir, 'ref.dump');
        mustExec(ctx.exec, ctx.reference.pg_dump, ['-Fc', '-f', archive, '-h', refEp.host, '-p', String(refEp.port), '-U', 'postgres', 'postgres'], {
          timeoutMs: ctx.queryTimeoutMs,
          caseId,
          phaseId: 'ref-dump-custom',
          isSetup: true,
        });
        const admin = await candServer.openClient();
        try {
          await mustQuery(admin, 'CREATE DATABASE dump_custom_check', caseId, 'create-db');
        } finally {
          admin.close();
        }
        mustExec(ctx.exec, ctx.candidate.pg_restore, ['-h', candEp.host, '-p', String(candEp.port), '-U', 'postgres', '-d', 'dump_custom_check', archive], {
          timeoutMs: ctx.queryTimeoutMs,
          caseId,
          phaseId: 'cand-pg_restore-custom',
        });
        const refVerify = await verifyClusterState(refServer, verifySql, 'pgdump-ref-verify', false);
        const customClient = await candServer.openClient({ database: 'dump_custom_check' });
        try {
          const snap = (await runSqlFile(customClient, verifySql)).map(i => canonicalizeOutcome(i, { ordered: true }));
          if (JSON.stringify(snap) !== JSON.stringify(refVerify)) {
            throw new MismatchError('pg_restore custom binary snapshot diverged', { caseId, phaseId: 'pg-restore-verify' });
          }
        } finally {
          customClient.close();
        }
        return { detail: 'pg_dump plain (psql restore) and custom binary (-Fc + pg_restore) round-trip matched', digest: sha256(norm(candDumpSql)) };
      });
    },
  },
  {
    id: 'storage-cluster-cli-parity',
    category: 'storage-durability-and-pgdata',
    unit: 'cluster-cli',
    description: 'Candidate pg_ctl (start/status/SIGHUP reload/restart/stop), pg_controldata, pg_checksums (clean+corrupt), pg_waldump records, and pg_resetwal -n parity',
    async run(ctx) {
      const caseId = 'storage-cluster-cli-parity';
      const pgdata = join(ctx.workDir, 'cli-cluster');
      mustExec(ctx.exec, ctx.candidate.initdb, ['-D', pgdata, '--username=postgres', '--auth=trust', '--encoding=UTF8', '--locale=C', '--data-checksums'], {
        timeoutMs: 60_000,
        caseId,
        phaseId: 'initdb',
      });
      const port = await allocateFreePort();
      const logFile = join(ctx.workDir, 'pg_ctl.log');
      const pgOpts = `-h 127.0.0.1 -p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=`;
      let started = false;
      let corruptProbeRelPath = '';
      const archiveDir = join(ctx.workDir, 'wal-archive');
      await mkdir(archiveDir, { recursive: true });
      const copyProgOut = join(ctx.workDir, 'copy-prog.txt');
      try {
        mustExec(ctx.exec, ctx.candidate.pg_ctl, ['-D', pgdata, '-l', logFile, '-o', pgOpts, 'start'], { timeoutMs: ctx.queryTimeoutMs, caseId, phaseId: 'pg_ctl-start' });
        started = true;
        mustExec(ctx.exec, ctx.candidate.pg_ctl, ['-D', pgdata, 'status'], { timeoutMs: ctx.queryTimeoutMs, caseId, phaseId: 'pg_ctl-status' });
        mustExec(ctx.exec, ctx.candidate.pg_isready, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres'], { timeoutMs: ctx.queryTimeoutMs, caseId, phaseId: 'pg_isready' });
        mustExec(ctx.exec, ctx.candidate.createdb, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', 'cli_smoke_db'], { timeoutMs: ctx.queryTimeoutMs, caseId, phaseId: 'createdb' });
        const psqlOut = mustExec(
          ctx.exec,
          ctx.candidate.psql,
          ['-X', '-At', '-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'cli_smoke_db', '-c', "SELECT 'cand-psql-ok'"],
          { timeoutMs: ctx.queryTimeoutMs, caseId, phaseId: 'cand-psql' },
        ).trim();
        if (psqlOut !== 'cand-psql-ok') {
          throw new MismatchError(`Candidate psql returned "${psqlOut}", expected "cand-psql-ok"`, { caseId, phaseId: 'cand-psql' });
        }
        mustExec(ctx.exec, ctx.candidate.dropdb, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', 'cli_smoke_db'], { timeoutMs: ctx.queryTimeoutMs, caseId, phaseId: 'dropdb' });
        const pgCfgVer = mustExec(ctx.exec, ctx.candidate.pg_config, ['--version'], { timeoutMs: ctx.queryTimeoutMs, caseId, phaseId: 'pg_config' }).trim();
        if (!pgCfgVer.includes('19')) {
          throw new MismatchError(`Candidate pg_config --version did not report PostgreSQL 19: "${pgCfgVer}"`, { caseId, phaseId: 'pg_config' });
        }
        await appendFile(
          join(pgdata, 'postgresql.conf'),
          `\nwork_mem = '8MB'\narchive_mode = on\narchive_command = 'cp "%p" "${archiveDir}/%f"'\n`,
          'utf8',
        );
        mustExec(ctx.exec, ctx.candidate.pg_ctl, ['-D', pgdata, 'reload'], { timeoutMs: ctx.queryTimeoutMs, caseId, phaseId: 'pg_ctl-reload' });
        let workMem = '';
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && workMem !== '8MB') {
          const client = new PgWireClient({ host: '127.0.0.1', port, timeoutMs: 5000 });
          try {
            await client.connect();
            workMem = (await client.query('SHOW work_mem')).results[0]?.rows[0]?.[0] ?? '';
          } finally {
            client.close();
          }
          if (workMem !== '8MB') await delay(50);
        }
        if (workMem !== '8MB') {
          throw new MismatchError(`pg_ctl reload did not apply work_mem='8MB' (observed "${workMem}")`, { caseId, phaseId: 'pg_ctl-reload-effect' });
        }
        const probeSetup = new PgWireClient({ host: '127.0.0.1', port, timeoutMs: ctx.queryTimeoutMs });
        try {
          await probeSetup.connect();
          await mustQuery(probeSetup, 'CREATE TABLE corrupt_probe (id INT, pad TEXT)', caseId, 'corrupt-probe-setup');
          await mustQuery(
            probeSetup,
            "INSERT INTO corrupt_probe SELECT g, repeat('X', 200) FROM generate_series(1, 40) AS g",
            caseId,
            'corrupt-probe-setup',
          );
          await mustQuery(
            probeSetup,
            `COPY (SELECT 'copy-program-ok') TO PROGRAM 'cat > "${copyProgOut}"'`,
            caseId,
            'copy-program',
          );
          const progText = (await readFile(copyProgOut, 'utf8')).trim();
          if (progText !== 'copy-program-ok') {
            throw new MismatchError(`COPY TO PROGRAM output mismatch: "${progText}"`, { caseId, phaseId: 'copy-program' });
          }
          await mustQuery(probeSetup, 'CHECKPOINT', caseId, 'corrupt-probe-setup');
          const relRes = await mustQuery(probeSetup, "SELECT pg_relation_filepath('corrupt_probe')", caseId, 'corrupt-probe-setup');
          corruptProbeRelPath = relRes.results[0]?.rows[0]?.[0] ?? '';
        } finally {
          probeSetup.close();
        }
        mustExec(ctx.exec, ctx.candidate.pg_ctl, ['-D', pgdata, '-l', logFile, '-o', pgOpts, 'restart'], { timeoutMs: ctx.queryTimeoutMs, caseId, phaseId: 'pg_ctl-restart' });
        const archClient = new PgWireClient({ host: '127.0.0.1', port, timeoutMs: ctx.queryTimeoutMs });
        try {
          await archClient.connect();
          await mustQuery(archClient, 'SELECT pg_switch_wal()', caseId, 'archive-switch-wal');
        } finally {
          archClient.close();
        }
        const archiveDeadline = Date.now() + 10_000;
        let archivedFiles: string[] = [];
        while (Date.now() < archiveDeadline && archivedFiles.length === 0) {
          archivedFiles = (await readdir(archiveDir)).filter(name => /^[0-9A-F]{24}$/.test(name));
          if (archivedFiles.length === 0) await delay(100);
        }
        if (archivedFiles.length === 0) {
          throw new MismatchError(`archive_command produced no archived WAL segments under ${archiveDir}`, {
            caseId,
            phaseId: 'archive-command',
          });
        }
        mustExec(ctx.exec, ctx.candidate.pg_ctl, ['-D', pgdata, '-m', 'fast', 'stop'], { timeoutMs: ctx.queryTimeoutMs, caseId, phaseId: 'pg_ctl-stop' });
        started = false;
      } finally {
        if (started) ctx.exec(ctx.candidate.pg_ctl, ['-D', pgdata, '-m', 'immediate', 'stop'], { timeoutMs: 10_000 });
      }

      const refFields = parseControlFields(mustExec(ctx.exec, ctx.reference.pg_controldata, ['-D', pgdata], { timeoutMs: ctx.queryTimeoutMs, caseId, phaseId: 'pg_controldata-ref' }));
      const candFields = parseControlFields(mustExec(ctx.exec, ctx.candidate.pg_controldata, ['-D', pgdata], { timeoutMs: ctx.queryTimeoutMs, caseId, phaseId: 'pg_controldata-cand' }));
      const keys = [
        'pg_control version number',
        'Catalog version number',
        'Database cluster state',
        'Database block size',
        'WAL block size',
        'Bytes per WAL segment',
        'Maximum data alignment',
        'Data page checksum version',
      ];
      for (const key of keys) {
        if (!refFields[key] || refFields[key] !== candFields[key]) {
          throw new MismatchError(`pg_controldata "${key}" mismatch: ref "${refFields[key]}" vs cand "${candFields[key]}"`, { caseId, phaseId: 'pg_controldata' });
        }
      }

      for (const flag of ['--disable', '--enable', '--check'] as const) {
        mustExec(ctx.exec, ctx.candidate.pg_checksums, [flag, '-D', pgdata], { timeoutMs: ctx.queryTimeoutMs, caseId, phaseId: `pg_checksums-${flag}` });
      }
      const corruptDir = join(ctx.workDir, 'cli-cluster-corrupt');
      await cp(pgdata, corruptDir, { recursive: true });
      if (!corruptProbeRelPath) throw new SetupError('pg_relation_filepath(corrupt_probe) returned empty path');
      const relFile = join(corruptDir, corruptProbeRelPath);
      const fh = await open(relFile, 'r+');
      try {
        const b = Buffer.alloc(1);
        await fh.read(b, 0, 1, 100);
        b[0] ^= 0xff;
        await fh.write(b, 0, 1, 100);
      } finally {
        await fh.close();
      }
      if (ctx.exec(ctx.candidate.pg_checksums, ['--check', '-D', corruptDir], { timeoutMs: ctx.queryTimeoutMs }).status === 0) {
        throw new MismatchError('Candidate pg_checksums --check failed to detect corrupted page', { caseId, phaseId: 'pg_checksums-corrupt' });
      }
      const corruptServer = new ManagedPgServer({
        role: 'candidate',
        postgresBin: ctx.candidate.postgres,
        initdbBin: ctx.candidate.initdb,
        pgdata: corruptDir,
        exec: ctx.exec,
        timeoutMs: ctx.queryTimeoutMs,
      });
      try {
        await corruptServer.start();
        const cClient = await corruptServer.openClient();
        try {
          const corruptRes = await cClient.query('SELECT count(*) FROM corrupt_probe');
          if (corruptRes.ok || corruptRes.error?.sqlstate !== 'XX001') {
            throw new MismatchError(
              `Corrupt page query expected SQLSTATE XX001, got ok=${corruptRes.ok} sqlstate=${corruptRes.error?.sqlstate}`,
              { caseId, phaseId: 'corrupt-page-xx001' },
            );
          }
          await mustQuery(cClient, 'SELECT 1', caseId, 'corrupt-page-alive');
        } finally {
          cClient.close();
        }
      } finally {
        await corruptServer.stop();
      }

      const refWal = await dumpWalRecords(ctx.reference.pg_waldump, pgdata, ctx.exec, ctx.queryTimeoutMs, caseId, 'pg_waldump-ref');
      const candWal = await dumpWalRecords(ctx.candidate.pg_waldump, pgdata, ctx.exec, ctx.queryTimeoutMs, caseId, 'pg_waldump-cand');
      if (JSON.stringify(refWal) !== JSON.stringify(candWal)) {
        throw new MismatchError(`pg_waldump decoded records mismatch: ref ${refWal.length} vs cand ${candWal.length}`, { caseId, phaseId: 'pg_waldump-parity' });
      }
      const resetOut = mustExec(ctx.exec, ctx.candidate.pg_resetwal, ['-n', '-D', pgdata], { timeoutMs: ctx.queryTimeoutMs, caseId, phaseId: 'pg_resetwal' });
      if (!resetOut.includes(String(PINNED_REFERENCE.pgControlVersion))) {
        throw new MismatchError(`Candidate pg_resetwal -n missing control version ${PINNED_REFERENCE.pgControlVersion}`, { caseId, phaseId: 'pg_resetwal' });
      }

      return {
        detail: 'pg_ctl (incl. SIGHUP reload), pg_controldata, pg_checksums (clean+corrupt), corrupt-page XX001 resilience, pg_waldump records, and pg_resetwal -n matched',
        digest: sha256(keys.map(k => `${k}=${candFields[k]}`).join('\n')),
      };
    },
  },
  {
    id: 'storage-pgbench-crash-loop',
    category: 'storage-durability-and-pgdata',
    unit: 'pgbench',
    description: 'Concurrent pgbench transactional workload with mid-flight SIGKILL and double-entry accounting invariant check',
    async run(ctx) {
      const caseId = 'storage-pgbench-crash-loop';
      return withCandidateServer(ctx, 'pgbench', async server => {
        const ep0 = server.endpoint();
        mustExec(ctx.exec, ctx.reference.pgbench, ['-i', '-s', '1', '-h', ep0.host, '-p', String(ep0.port), '-U', 'postgres', 'postgres'], {
          timeoutMs: Math.max(ctx.queryTimeoutMs, 300_000),
          caseId,
          phaseId: 'pgbench-init',
        });
        let priorHistory = 0;
        const digests: string[] = [];
        for (let iter = 0; iter < 2; iter += 1) {
          const ep = server.endpoint();
          let benchStderr = '';
          const proc = spawn(ctx.reference.pgbench, ['-c', '4', '-j', '2', '-T', '15', '-h', ep.host, '-p', String(ep.port), '-U', 'postgres', 'postgres'], {
            stdio: ['ignore', 'ignore', 'pipe'],
          });
          proc.stderr?.on('data', (c: Buffer) => {
            benchStderr = `${benchStderr}${c.toString('utf8')}`.slice(-8192);
          });
          const done = new Promise<void>(r => {
            proc.once('exit', () => r());
            proc.once('error', () => r());
          });
          const progress = await server.openClient();
          try {
            const deadline = Date.now() + 10_000;
            while (Date.now() < deadline) {
              const hist = await progress.query('SELECT count(*)::int FROM pgbench_history');
              if (hist.ok && Number(hist.results[0]?.rows[0]?.[0] ?? '0') > priorHistory) break;
              await delay(100);
            }
          } finally {
            progress.close();
          }
          await server.killHard();
          await Promise.race([done, delay(5000)]);
          if (proc.exitCode === null && proc.signalCode === null) {
            proc.kill('SIGKILL');
            await done;
          }
          await server.start();
          priorHistory = await assertTpcbInvariants(
            server,
            100_000,
            priorHistory + 1,
            caseId,
            `pgbench-iter-${iter}`,
            benchStderr ? `\npgbench stderr: ${benchStderr.trim()}` : '',
          );
          digests.push(`iter${iter}:acct=100000:bal=t,t,t`);
        }
        return {
          detail: `pgbench concurrent load + 2 SIGKILL cycles preserved 100000 accounts, ${priorHistory} committed txns, and TPC-B invariants`,
          digest: sha256(digests.join('\n')),
        };
      });
    },
  },
  {
    id: 'storage-replication-parity',
    category: 'storage-durability-and-pgdata',
    unit: 'replication',
    description: 'Cross-engine physical streaming replication (C<->Rust pg_basebackup + hot standby) and logical replication (PUBLICATION/SUBSCRIPTION via pgoutput)',
    async run(ctx) {
      const caseId = 'storage-replication-parity';
      const replArgs = ['-c', 'wal_level=logical', '-c', 'max_wal_senders=6', '-c', 'max_replication_slots=6', '-c', 'max_logical_replication_workers=4'];
      const mk = (role: 'reference' | 'candidate', name: string, extra: readonly string[] = []) => {
        const bins = role === 'reference' ? ctx.reference : ctx.candidate;
        return new ManagedPgServer({
          role,
          postgresBin: bins.postgres,
          initdbBin: bins.initdb,
          pgdata: join(ctx.workDir, name),
          exec: ctx.exec,
          extraArgs: [...replArgs, ...extra],
          timeoutMs: ctx.queryTimeoutMs,
        });
      };
      const [primary, standby, subscriber, refPrimary, candFromRefStandby, refSubscriber] = [
        mk('candidate', 'repl-primary'),
        mk('candidate', 'repl-standby', ['-c', 'hot_standby=on']),
        mk('candidate', 'repl-subscriber'),
        mk('reference', 'repl-ref-primary'),
        mk('candidate', 'repl-cand-from-ref-standby', ['-c', 'hot_standby=on']),
        mk('reference', 'repl-ref-subscriber'),
      ];
      try {
        primary.initCluster();
        await appendFile(join(primary.pgdata, 'pg_hba.conf'), '\nhost replication all 127.0.0.1/32 trust\n', 'utf8');
        await primary.start();
        const primaryEp = primary.endpoint();
        mustExec(
          ctx.exec,
          ctx.reference.pg_basebackup,
          ['-h', primaryEp.host, '-p', String(primaryEp.port), '-U', 'postgres', '-D', standby.pgdata, '-R', '-X', 'stream', '-c', 'fast'],
          { timeoutMs: Math.max(ctx.queryTimeoutMs, 120_000), caseId, phaseId: 'pg_basebackup' },
        );
        await standby.start();
        const [pubClient, standbyClient] = await Promise.all([primary.openClient(), standby.openClient()]);
        try {
          for (const sql of [
            'CREATE TABLE repl_phys (id INT PRIMARY KEY, val TEXT NOT NULL)',
            "INSERT INTO repl_phys VALUES (1, 'one'), (2, 'two')",
            "UPDATE repl_phys SET val = 'two-updated' WHERE id = 2",
          ]) {
            await mustQuery(pubClient, sql, caseId, 'physical-write');
          }
          const physRows = await waitForRows(
            standbyClient,
            'SELECT id, val FROM repl_phys ORDER BY id',
            [['1', 'one'], ['2', 'two-updated']],
            15_000,
            caseId,
            'physical-verify',
          );

          subscriber.initCluster();
          refSubscriber.initCluster();
          await Promise.all([subscriber.start(), refSubscriber.start()]);
          const [subClient, refSubClient] = await Promise.all([subscriber.openClient(), refSubscriber.openClient()]);
          try {
            const schema = 'CREATE TABLE repl_logical (id INT PRIMARY KEY, val TEXT NOT NULL)';
            await mustQuery(pubClient, schema, caseId, 'logical-setup');
            await mustQuery(subClient, schema, caseId, 'logical-setup');
            await mustQuery(refSubClient, schema, caseId, 'logical-setup-ref', 'reference');
            await mustQuery(pubClient, 'CREATE PUBLICATION pub_raa FOR TABLE repl_logical', caseId, 'create-pub');
            const connStr = `host=${primaryEp.host} port=${primaryEp.port} user=postgres dbname=postgres`;
            await mustQuery(
              subClient,
              `CREATE SUBSCRIPTION sub_raa CONNECTION '${connStr}' PUBLICATION pub_raa`,
              caseId,
              'create-sub',
            );
            await mustQuery(
              refSubClient,
              `CREATE SUBSCRIPTION sub_raa_ref CONNECTION '${connStr}' PUBLICATION pub_raa`,
              caseId,
              'create-sub-ref',
            );
            for (const sql of [
              "INSERT INTO repl_logical VALUES (1, 'alpha'), (2, 'beta'), (3, 'gamma')",
              "UPDATE repl_logical SET val = 'beta-v2' WHERE id = 2",
              'DELETE FROM repl_logical WHERE id = 3',
            ]) {
              await mustQuery(pubClient, sql, caseId, 'logical-dml');
            }
            const expectedLogical = [['1', 'alpha'], ['2', 'beta-v2']];
            const logRows = await waitForRows(
              subClient,
              'SELECT id, val FROM repl_logical ORDER BY id',
              expectedLogical,
              20_000,
              caseId,
              'logical-verify',
            );
            const refLogRows = await waitForRows(
              refSubClient,
              'SELECT id, val FROM repl_logical ORDER BY id',
              expectedLogical,
              20_000,
              caseId,
              'logical-verify-ref-subscriber',
            );
            await Promise.all([
              subClient.query('DROP SUBSCRIPTION sub_raa'),
              refSubClient.query('DROP SUBSCRIPTION sub_raa_ref'),
            ]);

            refPrimary.initCluster();
            await appendFile(join(refPrimary.pgdata, 'pg_hba.conf'), '\nhost replication all 127.0.0.1/32 trust\n', 'utf8');
            await refPrimary.start();
            const refPrimaryEp = refPrimary.endpoint();
            mustExec(
              ctx.exec,
              ctx.reference.pg_basebackup,
              ['-h', refPrimaryEp.host, '-p', String(refPrimaryEp.port), '-U', 'postgres', '-D', candFromRefStandby.pgdata, '-R', '-X', 'stream', '-c', 'fast'],
              { timeoutMs: Math.max(ctx.queryTimeoutMs, 120_000), caseId, phaseId: 'pg_basebackup-ref-to-cand', isSetup: true },
            );
            await candFromRefStandby.start();
            const [refPubClient, candStandbyClient] = await Promise.all([refPrimary.openClient(), candFromRefStandby.openClient()]);
            try {
              for (const sql of [
                'CREATE TABLE repl_cross (id INT PRIMARY KEY, val TEXT NOT NULL)',
                "INSERT INTO repl_cross VALUES (10, 'from-c'), (20, 'streamed')",
              ]) {
                await mustQuery(refPubClient, sql, caseId, 'cross-physical-write', 'reference');
              }
              const crossRows = await waitForRows(
                candStandbyClient,
                'SELECT id, val FROM repl_cross ORDER BY id',
                [['10', 'from-c'], ['20', 'streamed']],
                15_000,
                caseId,
                'cross-physical-verify',
              );
              const crossLogSchema = 'CREATE TABLE repl_from_c (id INT PRIMARY KEY, val TEXT NOT NULL)';
              await mustQuery(refPubClient, crossLogSchema, caseId, 'cross-logical-setup-ref', 'reference');
              await mustQuery(subClient, crossLogSchema, caseId, 'cross-logical-setup-cand');
              await mustQuery(refPubClient, 'CREATE PUBLICATION pub_from_c FOR TABLE repl_from_c', caseId, 'cross-create-pub', 'reference');
              const refConnStr = `host=${refPrimaryEp.host} port=${refPrimaryEp.port} user=postgres dbname=postgres`;
              await mustQuery(
                subClient,
                `CREATE SUBSCRIPTION sub_from_c CONNECTION '${refConnStr}' PUBLICATION pub_from_c`,
                caseId,
                'cross-create-sub',
              );
              for (const sql of [
                "INSERT INTO repl_from_c VALUES (1, 'c-one'), (2, 'c-two')",
                "UPDATE repl_from_c SET val = 'c-two-v2' WHERE id = 2",
              ]) {
                await mustQuery(refPubClient, sql, caseId, 'cross-logical-dml', 'reference');
              }
              const fromCRows = await waitForRows(
                subClient,
                'SELECT id, val FROM repl_from_c ORDER BY id',
                [['1', 'c-one'], ['2', 'c-two-v2']],
                20_000,
                caseId,
                'cross-logical-verify',
              );
              await subClient.query('DROP SUBSCRIPTION sub_from_c');
              return {
                detail: '4-way cross-engine physical streaming (Cand->Cand & C->Cand) and logical pgoutput replication (Cand->Cand, Cand->C & C->Cand) verified',
                digest: sha256(JSON.stringify({ phys: physRows, logical: logRows, refLogical: refLogRows, cross: crossRows, fromC: fromCRows })),
              };
            } finally {
              refPubClient.close();
              candStandbyClient.close();
            }
          } finally {
            subClient.close();
            refSubClient.close();
          }
        } finally {
          pubClient.close();
          standbyClient.close();
        }
      } finally {
        await candFromRefStandby.stop();
        await refPrimary.stop();
        await refSubscriber.stop();
        await subscriber.stop();
        await standby.stop();
        await primary.stop();
      }
    },
  },
  {
    id: 'storage-performance-and-eviction',
    category: 'storage-durability-and-pgdata',
    unit: 'performance',
    isolated: true,
    description: 'Isolated buffer-pool eviction stress (shared_buffers=4MB, scale=2, 8 clients), index plan & RSS bound check, and --release throughput floor vs C Postgres 19.0',
    async run(ctx) {
      const caseId = 'storage-performance-and-eviction';
      return withPairedServers(
        ctx,
        'perf',
        async (refServer, candServer) => {
          const [refEp, candEp] = [refServer.endpoint(), candServer.endpoint()];
          for (const [role, ep] of [['reference', refEp], ['candidate', candEp]] as const) {
            mustExec(ctx.exec, ctx.reference.pgbench, ['-i', '-s', '2', '-h', ep.host, '-p', String(ep.port), '-U', 'postgres', 'postgres'], {
              timeoutMs: Math.max(ctx.queryTimeoutMs, 300_000),
              caseId,
              phaseId: `pgbench-init-${role}`,
              isSetup: role === 'reference',
            });
          }
          const candClient = await candServer.openClient();
          try {
            const plan = await mustQuery(candClient, 'EXPLAIN (FORMAT JSON) SELECT abalance FROM pgbench_accounts WHERE aid = 42', caseId, 'index-plan');
            const planText = plan.results[0]?.rows[0]?.[0] ?? '';
            if (!/Index(?: Only)? Scan/.test(planText)) {
              throw new MismatchError(`Expected Index Scan on pgbench_accounts(aid), got: ${planText.slice(0, 300)}`, { caseId, phaseId: 'index-plan' });
            }
          } finally {
            candClient.close();
          }
          const refOut = mustExec(ctx.exec, ctx.reference.pgbench, ['-c', '8', '-j', '2', '-T', '5', '-h', refEp.host, '-p', String(refEp.port), '-U', 'postgres', 'postgres'], {
            timeoutMs: Math.max(ctx.queryTimeoutMs, 120_000),
            caseId,
            phaseId: 'pgbench-ref',
            isSetup: true,
          });
          const candOut = mustExec(ctx.exec, ctx.reference.pgbench, ['-c', '8', '-j', '2', '-T', '5', '-h', candEp.host, '-p', String(candEp.port), '-U', 'postgres', 'postgres'], {
            timeoutMs: Math.max(ctx.queryTimeoutMs, 120_000),
            caseId,
            phaseId: 'pgbench-cand',
          });
          const [refTps, candTps] = [parsePgbenchTps(refOut), parsePgbenchTps(candOut)];
          if (ctx.isRelease && refTps > 0 && candTps < refTps * 0.25) {
            throw new MismatchError(
              `Candidate --release throughput (${candTps.toFixed(1)} tps) fell below 0.25x reference (${refTps.toFixed(1)} tps)`,
              { caseId, phaseId: 'release-throughput-floor' },
            );
          }
          const candPid = candServer.pid();
          const rssKb = candPid ? readProcessRssKb(candPid, ctx.exec) : null;
          if (rssKb !== null && rssKb > 512 * 1024) {
            throw new MismatchError(
              `Candidate server RSS (${(rssKb / 1024).toFixed(1)} MiB) exceeded 512 MiB bound under shared_buffers=4MB`,
              { caseId, phaseId: 'eviction-rss-bound' },
            );
          }
          await assertTpcbInvariants(candServer, 200_000, 1, caseId, 'eviction-invariants');
          const rssLabel = rssKb !== null ? `, rss=${(rssKb / 1024).toFixed(1)} MiB` : '';
          return {
            detail: `isolated shared_buffers=4MB eviction workload (200k accounts, 8 clients, ref=${refTps.toFixed(1)} tps, cand=${candTps.toFixed(1)} tps${rssLabel}) passed`,
            digest: sha256('perf-eviction:acct=200000:bal=t,t,t:index-scan'),
          };
        },
        { extraArgs: ['-c', 'shared_buffers=4MB', '-c', 'max_connections=32'] },
      );
    },
  },
]);
