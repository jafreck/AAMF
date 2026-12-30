import { spawn } from 'node:child_process';
import { appendFile, cp, open, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { MismatchError, SetupError } from '../errors.ts';
import { PgWireClient, canonicalizeOutcome } from '../pgwire.ts';
import { PINNED_REFERENCE } from '../reference.ts';
import { ManagedPgServer } from '../server.ts';
import type { ExecFn, Scenario } from '../types.ts';
import { allocateFreePort, asUtf8, delay, sha256 } from '../util.ts';
import { runPsqlInput, runSqlFile, suitePath, withCandidateServer, withPairedServers } from './helpers.ts';

interface CrashRecoverySpec {
  setup: string[];
  committedBatches: Array<{ id: string; statements: string[] }>;
  uncommittedStatements: string[];
  verifySql: string;
  expectRows: Array<Array<string | null>>;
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
  const mx1 = await server.openClient();
  const mx2 = await server.openClient();
  try {
    await mx1.query('BEGIN');
    await mx2.query('BEGIN');
    const lock1 = await mx1.query('SELECT id FROM pgdata_items WHERE id = 1 FOR SHARE');
    const lock2 = await mx2.query('SELECT id FROM pgdata_items WHERE id = 1 FOR SHARE');
    if (!lock1.ok || !lock2.ok) {
      const msg = `${role} FOR SHARE multixact lock failed`;
      if (role === 'reference') throw new SetupError(msg);
      throw new MismatchError(msg, { caseId: 'storage-pgdata-wal-bidirectional', phaseId });
    }
    await mx1.query('COMMIT');
    await mx2.query('COMMIT');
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
        throw new MismatchError(
          `PGDATA verify query failed in ${phaseId}: [${item.error?.sqlstate}] ${item.error?.message}`,
          { caseId: 'storage-pgdata-wal-bidirectional', phaseId },
        );
      }
    }
    const ctrlRows = results[results.length - 1]?.results[0]?.rows ?? [];
    if (
      !ctrlRows.length ||
      Number(ctrlRows[0][0]) !== PINNED_REFERENCE.pgControlVersion ||
      Number(ctrlRows[0][1]) !== PINNED_REFERENCE.catalogVersionNo
    ) {
      throw new MismatchError(
        `PGDATA control/catalog version mismatch in ${phaseId}: got ${JSON.stringify(ctrlRows)}, expected [${PINNED_REFERENCE.pgControlVersion}, ${PINNED_REFERENCE.catalogVersionNo}]`,
        { caseId: 'storage-pgdata-wal-bidirectional', phaseId },
      );
    }
    const indexChecks: ReadonlyArray<readonly [string, string]> = [
      ['btree', "EXPLAIN (FORMAT JSON) SELECT count(*)::int FROM pgdata_items WHERE code = 'beta-v2'"],
      ['gin', "EXPLAIN (FORMAT JSON) SELECT count(*)::int FROM pgdata_items WHERE tags @> ARRAY['toast']"],
      ['gist', 'EXPLAIN (FORMAT JSON) SELECT count(*)::int FROM pgdata_items WHERE loc <@ box(point(0.0, 0.0), point(12.0, 12.0))'],
      ['spgist', 'EXPLAIN (FORMAT JSON) SELECT count(*)::int FROM pgdata_items WHERE loc2 <@ box(point(0.0, 0.0), point(12.0, 12.0))'],
      ['brin', 'EXPLAIN (FORMAT JSON) SELECT count(*)::int FROM pgdata_items WHERE id >= 300'],
    ];
    for (const [amName, explainSql] of indexChecks) {
      const planRes = await client.query(explainSql);
      const planJson = planRes.results[0]?.rows[0]?.[0] ?? '';
      if (!planRes.ok || !/Index(?: Only)? Scan|Bitmap Index Scan/.test(planJson)) {
        throw new MismatchError(
          `Expected index scan plan for ${amName} under enable_seqscan=off in ${phaseId}, got: ${planJson.slice(0, 400)} ${planRes.error?.message ?? ''}`,
          { caseId: 'storage-pgdata-wal-bidirectional', phaseId: `${phaseId}-plan-${amName}` },
        );
      }
    }
    if (runAmcheck) {
      const ext = await client.query('CREATE EXTENSION IF NOT EXISTS amcheck');
      if (!ext.ok) {
        if (ext.error?.sqlstate === '0A000' || ext.error?.sqlstate === '58P01') {
          throw new SetupError(`Reference PostgreSQL 19.0 missing contrib/amcheck extension: ${ext.error.message}`);
        }
        throw new MismatchError(`CREATE EXTENSION amcheck failed in ${phaseId}: ${ext.error?.message}`, {
          caseId: 'storage-pgdata-wal-bidirectional',
          phaseId: `${phaseId}-amcheck`,
        });
      }
      const heapCheck = await client.query("SELECT count(*)::int FROM verify_heapam('pgdata_items')");
      if (!heapCheck.ok || heapCheck.results[0]?.rows[0]?.[0] !== '0') {
        throw new MismatchError(
          `amcheck verify_heapam reported corruption in ${phaseId}: ${JSON.stringify(heapCheck.results[0]?.rows)} ${heapCheck.error?.message ?? ''}`,
          { caseId: 'storage-pgdata-wal-bidirectional', phaseId: `${phaseId}-amcheck` },
        );
      }
      const toastLookup = await client.query(
        "SELECT reltoastrelid::regclass::text FROM pg_class WHERE relname = 'pgdata_items' AND reltoastrelid <> 0",
      );
      const toastRel = toastLookup.results[0]?.rows[0]?.[0];
      if (toastLookup.ok && toastRel) {
        const toastCheck = await client.query(`SELECT count(*)::int FROM verify_heapam('${toastRel}')`);
        if (!toastCheck.ok || toastCheck.results[0]?.rows[0]?.[0] !== '0') {
          throw new MismatchError(
            `amcheck verify_heapam on TOAST relation ${toastRel} reported corruption in ${phaseId}: ${JSON.stringify(toastCheck.results[0]?.rows)} ${toastCheck.error?.message ?? ''}`,
            { caseId: 'storage-pgdata-wal-bidirectional', phaseId: `${phaseId}-amcheck-toast` },
          );
        }
      }
      for (const idxName of ['pgdata_items_pkey', 'pgdata_items_code_idx']) {
        const idxCheck = await client.query(`SELECT bt_index_check('${idxName}')`);
        if (!idxCheck.ok) {
          throw new MismatchError(
            `amcheck bt_index_check(${idxName}) failed in ${phaseId}: [${idxCheck.error?.sqlstate}] ${idxCheck.error?.message}`,
            { caseId: 'storage-pgdata-wal-bidirectional', phaseId: `${phaseId}-amcheck` },
          );
        }
      }
    }
    return results.map(item => canonicalizeOutcome(item, { ordered: true }));
  } finally {
    client.close();
  }
}

async function listWalSegments(pgdata: string): Promise<string[]> {
  const walDir = join(pgdata, 'pg_wal');
  const entries = (await readdir(walDir)).filter(name => /^[0-9A-F]{24}$/.test(name)).sort();
  return entries.map(name => join(walDir, name));
}

async function verifyWalDump(
  waldumpBin: string,
  pgdata: string,
  exec: ExecFn,
  timeoutMs: number,
  caseId: string,
  phaseId: string,
): Promise<string[]> {
  const segments = await listWalSegments(pgdata);
  if (segments.length === 0) {
    throw new MismatchError(`No WAL segment files found in ${join(pgdata, 'pg_wal')}`, { caseId, phaseId });
  }
  const walArgs =
    segments.length > 1
      ? ['-p', join(pgdata, 'pg_wal'), segments[0], segments[segments.length - 1]]
      : ['-p', join(pgdata, 'pg_wal'), segments[0]];
  const dump = exec(waldumpBin, walArgs, { timeoutMs });
  const lines = asUtf8(dump.stdout)
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('rmgr:'));
  if (dump.status !== 0 || lines.length === 0) {
    throw new MismatchError(
      `pg_waldump failed on ${segments[0]} (exit ${dump.status}): ${asUtf8(dump.stderr).trim()}`,
      { caseId, phaseId },
    );
  }
  return lines;
}

function parseWalDumpRecords(lines: readonly string[]): string[] {
  return lines.map(line => {
    const rmgr = /^rmgr:\s*([^\s]+)/.exec(line)?.[1] ?? '';
    const len = /\blen\s*\(rec\/tot\):\s*([^,]+)/.exec(line)?.[1]?.trim() ?? '';
    const lsn = /\blsn:\s*([^,]+)/.exec(line)?.[1]?.trim() ?? '';
    return `${rmgr}|${lsn}|${len}`;
  });
}

function parsePgbenchTps(output: string): number {
  const match = /\btps\s*=\s*([0-9]+(?:\.[0-9]+)?)/.exec(output);
  return match ? Number(match[1]) : 0;
}

function parseControlFields(output: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of output.split('\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return fields;
}

async function findRelationPageFile(pgdata: string): Promise<string | null> {
  const baseDir = join(pgdata, 'base');
  const dbs = (await readdir(baseDir)).filter(name => /^\d+$/.test(name)).sort();
  for (const db of dbs) {
    const dbDir = join(baseDir, db);
    const files = (await readdir(dbDir)).filter(name => /^\d+$/.test(name)).sort();
    for (const file of files) {
      const full = join(dbDir, file);
      const info = await stat(full);
      if (info.isFile() && info.size >= 8192) return full;
    }
  }
  return null;
}

export const STORAGE_SCENARIOS: readonly Scenario[] = Object.freeze<Scenario[]>([
  {
    id: 'storage-crash-recovery-sigkill',
    category: 'storage-durability-and-pgdata',
    unit: 'durability',
    description: 'SIGKILL crash durability with synchronous_commit=on preserving 100% committed and 0% uncommitted writes',
    async run(ctx) {
      const spec = JSON.parse(await readFile(suitePath(ctx, 'crash-recovery.json'), 'utf8')) as CrashRecoverySpec;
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
        const writer = await server.openClient();
        const inflight = await server.openClient();
        const twoPhase = await server.openClient();
        try {
          for (const sql of spec.setup) {
            const res = await writer.query(sql);
            if (!res.ok) {
              throw new MismatchError(`Crash setup failed: ${res.error?.message}`, {
                caseId: 'storage-crash-recovery-sigkill',
                phaseId: 'setup',
              });
            }
          }
          for (const batch of spec.committedBatches) {
            for (const sql of batch.statements) {
              const res = await writer.query(sql);
              if (!res.ok) {
                throw new MismatchError(`Crash batch ${batch.id} failed: ${res.error?.message}`, {
                  caseId: 'storage-crash-recovery-sigkill',
                  phaseId: batch.id,
                });
              }
            }
          }
          for (const sql of [
            'BEGIN',
            "INSERT INTO crash_ledger VALUES (4, 'prepared-2pc', 400)",
            "PREPARE TRANSACTION 'crash_2pc'",
          ]) {
            const res = await twoPhase.query(sql);
            if (!res.ok) {
              throw new MismatchError(`Crash 2PC prepare failed on "${sql}": ${res.error?.message}`, {
                caseId: 'storage-crash-recovery-sigkill',
                phaseId: 'prepare-2pc',
              });
            }
          }
          for (const sql of spec.uncommittedStatements) {
            const res = await inflight.query(sql);
            if (!res.ok) {
              throw new MismatchError(`Crash inflight statement failed: ${res.error?.message}`, {
                caseId: 'storage-crash-recovery-sigkill',
                phaseId: 'inflight',
              });
            }
          }
          const exit = await server.killHard();
          if (exit.signal !== 'SIGKILL') {
            throw new MismatchError(`Expected SIGKILL exit during crash test, got ${JSON.stringify(exit)}`, {
              caseId: 'storage-crash-recovery-sigkill',
              phaseId: 'sigkill',
            });
          }
        } finally {
          writer.close();
          inflight.close();
          twoPhase.close();
        }
        await server.start();
        const verifier = await server.openClient();
        try {
          const res = await verifier.query(spec.verifySql);
          if (!res.ok) {
            throw new MismatchError(
              `Post-crash verification query failed: [${res.error?.sqlstate}] ${res.error?.message}`,
              { caseId: 'storage-crash-recovery-sigkill', phaseId: 'post-crash-verify' },
            );
          }
          const actualRows = res.results[0]?.rows ?? [];
          if (JSON.stringify(actualRows) !== JSON.stringify(spec.expectRows)) {
            throw new MismatchError(
              `Crash recovery durability violation: expected ${JSON.stringify(spec.expectRows)}, got ${JSON.stringify(actualRows)}`,
              { caseId: 'storage-crash-recovery-sigkill', phaseId: 'post-crash-verify' },
            );
          }
          const prepCheck = await verifier.query("SELECT gid FROM pg_prepared_xacts WHERE gid = 'crash_2pc'");
          if (!prepCheck.ok || prepCheck.results[0]?.rows[0]?.[0] !== 'crash_2pc') {
            throw new MismatchError(
              `Prepared transaction crash_2pc was lost across SIGKILL recovery: ${JSON.stringify(prepCheck.results[0]?.rows)}`,
              { caseId: 'storage-crash-recovery-sigkill', phaseId: 'post-crash-2pc' },
            );
          }
          const commitPrep = await verifier.query("COMMIT PREPARED 'crash_2pc'");
          if (!commitPrep.ok) {
            throw new MismatchError(
              `COMMIT PREPARED crash_2pc failed after SIGKILL: [${commitPrep.error?.sqlstate}] ${commitPrep.error?.message}`,
              { caseId: 'storage-crash-recovery-sigkill', phaseId: 'post-crash-2pc-commit' },
            );
          }
          const after2pc = await verifier.query(spec.verifySql);
          const expectedWith2pc = [...spec.expectRows, ['4', 'prepared-2pc', '400']];
          const actualWith2pc = after2pc.results[0]?.rows ?? [];
          if (!after2pc.ok || JSON.stringify(actualWith2pc) !== JSON.stringify(expectedWith2pc)) {
            throw new MismatchError(
              `Post-2PC commit state mismatch: expected ${JSON.stringify(expectedWith2pc)}, got ${JSON.stringify(actualWith2pc)}`,
              { caseId: 'storage-crash-recovery-sigkill', phaseId: 'post-crash-2pc-verify' },
            );
          }
          return {
            detail: `SIGKILL crash recovery preserved ${spec.expectRows.length} committed rows, 1 prepared 2PC txn, and discarded uncommitted writes`,
            digest: sha256(JSON.stringify(actualWith2pc)),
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
    description: 'Bidirectional C<->Rust PGDATA/WAL clean + SIGKILL crash handoff, pg_controldata, pg_checksums, pg_waldump, and amcheck',
    async run(ctx) {
      const workloadSql = await readFile(suitePath(ctx, 'pgdata-workload.sql'), 'utf8');
      const verifySql = await readFile(suitePath(ctx, 'pgdata-verify.sql'), 'utf8');
      let expectedSnapshot: unknown;

      for (const mode of ['clean', 'sigkill'] as const) {
        const cToRustDir = join(ctx.workDir, `pgdata-c-to-rust-${mode}`);
        const cWriter = new ManagedPgServer({
          role: 'reference',
          postgresBin: ctx.reference.postgres,
          initdbBin: ctx.reference.initdb,
          pgdata: cToRustDir,
          exec: ctx.exec,
          timeoutMs: ctx.queryTimeoutMs,
        });
        const rReader = new ManagedPgServer({
          role: 'candidate',
          postgresBin: ctx.candidate.postgres,
          initdbBin: ctx.candidate.initdb,
          pgdata: cToRustDir,
          exec: ctx.exec,
          timeoutMs: ctx.queryTimeoutMs,
        });
        try {
          cWriter.initCluster();
          await cWriter.start();
          await runWorkloadWithMultiXact(cWriter, workloadSql, 'reference', `c-to-rust-${mode}`);
          if (mode === 'clean') {
            expectedSnapshot = await verifyClusterState(cWriter, verifySql, 'c-baseline', false);
            await cWriter.stop();
          } else {
            const inflight = await cWriter.openClient();
            try {
              await inflight.query('BEGIN');
              await inflight.query(
                "INSERT INTO pgdata_items (id, code, payload, tags, loc, loc2) VALUES (999, 'aborted', 'discard', ARRAY['bad'], point(0, 0), point(0, 0))",
              );
              await cWriter.killHard();
            } finally {
              inflight.close();
            }
          }
          await rReader.start();
          const rustOnCSnapshot = await verifyClusterState(rReader, verifySql, `c-to-rust-${mode}`, false);
          if (JSON.stringify(rustOnCSnapshot) !== JSON.stringify(expectedSnapshot)) {
            throw new MismatchError(`Rust Postgres reading C PGDATA (${mode}) produced divergent results`, {
              caseId: 'storage-pgdata-wal-bidirectional',
              phaseId: `c-to-rust-${mode}`,
            });
          }
        } finally {
          await rReader.stop();
          await cWriter.stop();
        }
      }

      for (const mode of ['clean', 'sigkill'] as const) {
        const rustToCDir = join(ctx.workDir, `pgdata-rust-to-c-${mode}`);
        const rWriter = new ManagedPgServer({
          role: 'candidate',
          postgresBin: ctx.candidate.postgres,
          initdbBin: ctx.candidate.initdb,
          pgdata: rustToCDir,
          exec: ctx.exec,
          timeoutMs: ctx.queryTimeoutMs,
        });
        const cReader = new ManagedPgServer({
          role: 'reference',
          postgresBin: ctx.reference.postgres,
          initdbBin: ctx.reference.initdb,
          pgdata: rustToCDir,
          exec: ctx.exec,
          timeoutMs: ctx.queryTimeoutMs,
        });
        try {
          rWriter.initCluster();
          await rWriter.start();
          await runWorkloadWithMultiXact(rWriter, workloadSql, 'candidate', `rust-to-c-${mode}`);
          if (mode === 'clean') {
            await rWriter.stop();
          } else {
            const inflight = await rWriter.openClient();
            try {
              await inflight.query('BEGIN');
              await inflight.query(
                "INSERT INTO pgdata_items (id, code, payload, tags, loc, loc2) VALUES (999, 'aborted', 'discard', ARRAY['bad'], point(0, 0), point(0, 0))",
              );
              await rWriter.killHard();
            } finally {
              inflight.close();
            }
          }
          const pgVersion = (await readFile(join(rustToCDir, 'PG_VERSION'), 'utf8')).trim();
          if (pgVersion !== PINNED_REFERENCE.pgMajorVersion) {
            throw new MismatchError(
              `Candidate PG_VERSION is "${pgVersion}", expected "${PINNED_REFERENCE.pgMajorVersion}"`,
              { caseId: 'storage-pgdata-wal-bidirectional', phaseId: `rust-to-c-${mode}-pg-version` },
            );
          }
          const ctrlCheck = ctx.exec(ctx.reference.pg_controldata, ['-D', rustToCDir], { timeoutMs: ctx.queryTimeoutMs });
          const ctrlOut = asUtf8(ctrlCheck.stdout);
          if (
            ctrlCheck.status !== 0 ||
            !ctrlOut.includes(String(PINNED_REFERENCE.pgControlVersion)) ||
            !ctrlOut.includes(String(PINNED_REFERENCE.catalogVersionNo))
          ) {
            throw new MismatchError(`Reference pg_controldata rejected Rust PGDATA (${mode}):\n${ctrlOut}`, {
              caseId: 'storage-pgdata-wal-bidirectional',
              phaseId: `rust-to-c-${mode}-controldata`,
            });
          }
          if (mode === 'clean') {
            const csumCheck = ctx.exec(ctx.reference.pg_checksums, ['--check', '-D', rustToCDir], {
              timeoutMs: ctx.queryTimeoutMs,
            });
            if (csumCheck.status !== 0) {
              throw new MismatchError(
                `Reference pg_checksums --check failed on Rust PGDATA:\n${asUtf8(csumCheck.stderr)}`,
                { caseId: 'storage-pgdata-wal-bidirectional', phaseId: 'rust-to-c-checksums' },
              );
            }
          }
          await verifyWalDump(
            ctx.reference.pg_waldump,
            rustToCDir,
            ctx.exec,
            ctx.queryTimeoutMs,
            'storage-pgdata-wal-bidirectional',
            `rust-to-c-${mode}-waldump`,
          );
          await cReader.start();
          const cOnRustSnapshot = await verifyClusterState(cReader, verifySql, `rust-to-c-${mode}`, true);
          if (JSON.stringify(cOnRustSnapshot) !== JSON.stringify(expectedSnapshot)) {
            throw new MismatchError(`Reference C Postgres reading Rust PGDATA (${mode}) produced divergent results`, {
              caseId: 'storage-pgdata-wal-bidirectional',
              phaseId: `rust-to-c-${mode}`,
            });
          }
        } finally {
          await cReader.stop();
          await rWriter.stop();
        }
      }

      return {
        detail: 'bidirectional C<->Rust PGDATA/WAL (clean + SIGKILL recovery) + pg_controldata + pg_checksums + pg_waldump + amcheck verified',
        digest: sha256(JSON.stringify(expectedSnapshot)),
      };
    },
  },
  {
    id: 'storage-pg-dump-roundtrip',
    category: 'storage-durability-and-pgdata',
    unit: 'dump',
    description: 'Cross-engine pg_dump plain (psql restore) and custom binary (-Fc + pg_restore) round-trip parity',
    async run(ctx) {
      const workloadSql = await readFile(suitePath(ctx, 'pgdata-workload.sql'), 'utf8');
      const verifySql = await readFile(suitePath(ctx, 'pgdata-verify.sql'), 'utf8');
      return withPairedServers(ctx, 'pgdump', async (refServer, candServer) => {
        await runWorkloadWithMultiXact(refServer, workloadSql, 'reference', 'pgdump-setup');
        const refEp = refServer.endpoint();
        const candEp = candServer.endpoint();

        const dumpRef = ctx.exec(
          ctx.reference.pg_dump,
          ['-h', refEp.host, '-p', String(refEp.port), '-U', 'postgres', 'postgres'],
          { timeoutMs: ctx.queryTimeoutMs, isSetup: true },
        );
        if (dumpRef.status !== 0) {
          throw new SetupError(`Reference pg_dump failed: ${asUtf8(dumpRef.stderr)}`);
        }
        const refDumpSql = asUtf8(dumpRef.stdout);
        runPsqlInput(ctx.exec, ctx.reference.psql, candEp, refDumpSql, {
          timeoutMs: ctx.queryTimeoutMs,
          caseId: 'storage-pg-dump-roundtrip',
          phaseId: 'psql-restore-plain',
        });

        const dumpCand = ctx.exec(
          ctx.reference.pg_dump,
          ['-h', candEp.host, '-p', String(candEp.port), '-U', 'postgres', 'postgres'],
          { timeoutMs: ctx.queryTimeoutMs },
        );
        if (dumpCand.status !== 0) {
          throw new MismatchError(
            `pg_dump against candidate failed (exit ${dumpCand.status}): ${asUtf8(dumpCand.stderr)}`,
            { caseId: 'storage-pg-dump-roundtrip', phaseId: 'dump-from-candidate' },
          );
        }
        const canonicalDump = (text: string): string =>
          text
            .split('\n')
            .filter(line => !line.startsWith('--') && !line.startsWith('\\restrict ') && !line.startsWith('\\unrestrict '))
            .map(line => line.trim())
            .filter(Boolean)
            .join('\n');
        const canonicalRef = canonicalDump(refDumpSql);
        const canonicalCand = canonicalDump(asUtf8(dumpCand.stdout));
        if (canonicalRef !== canonicalCand) {
          throw new MismatchError('pg_dump plain output from candidate differs from reference C PostgreSQL 19.0', {
            caseId: 'storage-pg-dump-roundtrip',
            phaseId: 'dump-compare',
          });
        }

        const customArchive = join(ctx.workDir, 'ref.dump');
        const dumpCustom = ctx.exec(
          ctx.reference.pg_dump,
          ['-Fc', '-f', customArchive, '-h', refEp.host, '-p', String(refEp.port), '-U', 'postgres', 'postgres'],
          { timeoutMs: ctx.queryTimeoutMs, isSetup: true },
        );
        if (dumpCustom.status !== 0) {
          throw new SetupError(`Reference pg_dump -Fc failed: ${asUtf8(dumpCustom.stderr)}`);
        }
        const candAdmin = await candServer.openClient();
        try {
          const created = await candAdmin.query('CREATE DATABASE dump_custom_check');
          if (!created.ok) {
            throw new MismatchError(`CREATE DATABASE dump_custom_check failed: ${created.error?.message}`, {
              caseId: 'storage-pg-dump-roundtrip',
              phaseId: 'create-custom-db',
            });
          }
        } finally {
          candAdmin.close();
        }
        const restored = ctx.exec(
          ctx.reference.pg_restore,
          ['-h', candEp.host, '-p', String(candEp.port), '-U', 'postgres', '-d', 'dump_custom_check', customArchive],
          { timeoutMs: ctx.queryTimeoutMs },
        );
        if (restored.status !== 0) {
          throw new MismatchError(
            `pg_restore -Fc into candidate failed (exit ${restored.status}): ${asUtf8(restored.stderr)}`,
            { caseId: 'storage-pg-dump-roundtrip', phaseId: 'pg-restore-custom' },
          );
        }
        const refVerify = await verifyClusterState(refServer, verifySql, 'pgdump-ref-verify', false);
        const customClient = await candServer.openClient({ database: 'dump_custom_check' });
        try {
          const customRes = await runSqlFile(customClient, verifySql);
          const customSnap = customRes.map(item => canonicalizeOutcome(item, { ordered: true }));
          if (JSON.stringify(customSnap) !== JSON.stringify(refVerify)) {
            throw new MismatchError('pg_restore custom binary archive snapshot diverged from reference', {
              caseId: 'storage-pg-dump-roundtrip',
              phaseId: 'pg-restore-verify',
            });
          }
        } finally {
          customClient.close();
        }
        return {
          detail: 'pg_dump plain (psql restore) and custom binary (-Fc + pg_restore) round-trip matched',
          digest: sha256(canonicalCand),
        };
      });
    },
  },
  {
    id: 'storage-cluster-cli-parity',
    category: 'storage-durability-and-pgdata',
    unit: 'cluster-cli',
    description: 'Candidate pg_ctl, pg_controldata, pg_checksums (clean + corruption detect), pg_waldump, and pg_resetwal --dry-run parity',
    async run(ctx) {
      const pgdata = join(ctx.workDir, 'cli-cluster');
      const initRes = ctx.exec(
        ctx.candidate.initdb,
        ['-D', pgdata, '--username=postgres', '--auth=trust', '--encoding=UTF8', '--locale=C', '--data-checksums'],
        { timeoutMs: 60_000 },
      );
      if (initRes.status !== 0) {
        throw new MismatchError(`Candidate initdb failed: ${asUtf8(initRes.stderr)}`, {
          caseId: 'storage-cluster-cli-parity',
          phaseId: 'initdb',
        });
      }
      const port = await allocateFreePort();
      const logFile = join(ctx.workDir, 'pg_ctl.log');
      const pgOpts = `-h 127.0.0.1 -p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=`;
      let started = false;
      try {
        const startRes = ctx.exec(ctx.candidate.pg_ctl, ['-D', pgdata, '-l', logFile, '-o', pgOpts, 'start'], {
          timeoutMs: ctx.queryTimeoutMs,
        });
        if (startRes.status !== 0) {
          throw new MismatchError(
            `Candidate pg_ctl start failed (exit ${startRes.status}): ${asUtf8(startRes.stderr)} ${asUtf8(startRes.stdout)}`,
            { caseId: 'storage-cluster-cli-parity', phaseId: 'pg_ctl-start' },
          );
        }
        started = true;
        const statusRes = ctx.exec(ctx.candidate.pg_ctl, ['-D', pgdata, 'status'], { timeoutMs: ctx.queryTimeoutMs });
        if (statusRes.status !== 0) {
          throw new MismatchError(`Candidate pg_ctl status failed while running (exit ${statusRes.status})`, {
            caseId: 'storage-cluster-cli-parity',
            phaseId: 'pg_ctl-status',
          });
        }
        await appendFile(join(pgdata, 'postgresql.conf'), "\nwork_mem = '8MB'\n", 'utf8');
        const reloadRes = ctx.exec(ctx.candidate.pg_ctl, ['-D', pgdata, 'reload'], { timeoutMs: ctx.queryTimeoutMs });
        if (reloadRes.status !== 0) {
          throw new MismatchError(`Candidate pg_ctl reload failed (exit ${reloadRes.status}): ${asUtf8(reloadRes.stderr)}`, {
            caseId: 'storage-cluster-cli-parity',
            phaseId: 'pg_ctl-reload',
          });
        }
        const reloadDeadline = Date.now() + 5000;
        let reloadedWorkMem = '';
        while (Date.now() < reloadDeadline) {
          const checkClient = new PgWireClient({ host: '127.0.0.1', port, timeoutMs: 5000 });
          try {
            await checkClient.connect();
            const showRes = await checkClient.query('SHOW work_mem');
            reloadedWorkMem = showRes.results[0]?.rows[0]?.[0] ?? '';
            if (reloadedWorkMem === '8MB') break;
          } finally {
            checkClient.close();
          }
          await delay(50);
        }
        if (reloadedWorkMem !== '8MB') {
          throw new MismatchError(
            `Candidate pg_ctl reload (SIGHUP) did not apply updated work_mem='8MB' (observed "${reloadedWorkMem}")`,
            { caseId: 'storage-cluster-cli-parity', phaseId: 'pg_ctl-reload-effect' },
          );
        }
        const restartRes = ctx.exec(ctx.candidate.pg_ctl, ['-D', pgdata, '-l', logFile, '-o', pgOpts, 'restart'], {
          timeoutMs: ctx.queryTimeoutMs,
        });
        if (restartRes.status !== 0) {
          throw new MismatchError(`Candidate pg_ctl restart failed (exit ${restartRes.status}): ${asUtf8(restartRes.stderr)}`, {
            caseId: 'storage-cluster-cli-parity',
            phaseId: 'pg_ctl-restart',
          });
        }
        const stopRes = ctx.exec(ctx.candidate.pg_ctl, ['-D', pgdata, '-m', 'fast', 'stop'], {
          timeoutMs: ctx.queryTimeoutMs,
        });
        if (stopRes.status !== 0) {
          throw new MismatchError(`Candidate pg_ctl stop failed (exit ${stopRes.status}): ${asUtf8(stopRes.stderr)}`, {
            caseId: 'storage-cluster-cli-parity',
            phaseId: 'pg_ctl-stop',
          });
        }
        started = false;
      } finally {
        if (started) {
          ctx.exec(ctx.candidate.pg_ctl, ['-D', pgdata, '-m', 'immediate', 'stop'], { timeoutMs: 10_000 });
        }
      }

      const refCtrl = ctx.exec(ctx.reference.pg_controldata, ['-D', pgdata], { timeoutMs: ctx.queryTimeoutMs });
      const candCtrl = ctx.exec(ctx.candidate.pg_controldata, ['-D', pgdata], { timeoutMs: ctx.queryTimeoutMs });
      if (refCtrl.status !== 0 || candCtrl.status !== 0) {
        throw new MismatchError(`pg_controldata failed (ref=${refCtrl.status}, cand=${candCtrl.status})`, {
          caseId: 'storage-cluster-cli-parity',
          phaseId: 'pg_controldata',
        });
      }
      const refFields = parseControlFields(asUtf8(refCtrl.stdout));
      const candFields = parseControlFields(asUtf8(candCtrl.stdout));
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
          throw new MismatchError(
            `pg_controldata field "${key}" mismatch: reference "${refFields[key]}" vs candidate "${candFields[key]}"`,
            { caseId: 'storage-cluster-cli-parity', phaseId: 'pg_controldata' },
          );
        }
      }

      const csumDisable = ctx.exec(ctx.candidate.pg_checksums, ['--disable', '-D', pgdata], {
        timeoutMs: ctx.queryTimeoutMs,
      });
      if (csumDisable.status !== 0) {
        throw new MismatchError(`Candidate pg_checksums --disable failed: ${asUtf8(csumDisable.stderr)}`, {
          caseId: 'storage-cluster-cli-parity',
          phaseId: 'pg_checksums-disable',
        });
      }
      const csumEnable = ctx.exec(ctx.candidate.pg_checksums, ['--enable', '-D', pgdata], {
        timeoutMs: ctx.queryTimeoutMs,
      });
      if (csumEnable.status !== 0) {
        throw new MismatchError(`Candidate pg_checksums --enable failed: ${asUtf8(csumEnable.stderr)}`, {
          caseId: 'storage-cluster-cli-parity',
          phaseId: 'pg_checksums-enable',
        });
      }
      const csumOk = ctx.exec(ctx.candidate.pg_checksums, ['--check', '-D', pgdata], { timeoutMs: ctx.queryTimeoutMs });
      if (csumOk.status !== 0) {
        throw new MismatchError(`Candidate pg_checksums --check failed on clean cluster: ${asUtf8(csumOk.stderr)}`, {
          caseId: 'storage-cluster-cli-parity',
          phaseId: 'pg_checksums-clean',
        });
      }
      const corruptDir = join(ctx.workDir, 'cli-cluster-corrupt');
      await cp(pgdata, corruptDir, { recursive: true });
      const relFile = await findRelationPageFile(corruptDir);
      if (!relFile) throw new SetupError(`Could not find 8 KiB relation file under ${corruptDir}/base`);
      const fh = await open(relFile, 'r+');
      try {
        const byte = Buffer.alloc(1);
        await fh.read(byte, 0, 1, 100);
        byte[0] ^= 0xff;
        await fh.write(byte, 0, 1, 100);
      } finally {
        await fh.close();
      }
      const csumBad = ctx.exec(ctx.candidate.pg_checksums, ['--check', '-D', corruptDir], {
        timeoutMs: ctx.queryTimeoutMs,
      });
      if (csumBad.status === 0) {
        throw new MismatchError('Candidate pg_checksums --check failed to detect corrupted relation page byte', {
          caseId: 'storage-cluster-cli-parity',
          phaseId: 'pg_checksums-corrupt',
        });
      }

      const refWalLines = await verifyWalDump(
        ctx.reference.pg_waldump,
        pgdata,
        ctx.exec,
        ctx.queryTimeoutMs,
        'storage-cluster-cli-parity',
        'pg_waldump-ref',
      );
      const candWalLines = await verifyWalDump(
        ctx.candidate.pg_waldump,
        pgdata,
        ctx.exec,
        ctx.queryTimeoutMs,
        'storage-cluster-cli-parity',
        'pg_waldump-cand',
      );
      const refWalRecords = parseWalDumpRecords(refWalLines);
      const candWalRecords = parseWalDumpRecords(candWalLines);
      if (JSON.stringify(refWalRecords) !== JSON.stringify(candWalRecords)) {
        throw new MismatchError(
          `pg_waldump decoded records mismatch: reference ${refWalRecords.length} records vs candidate ${candWalRecords.length} records`,
          { caseId: 'storage-cluster-cli-parity', phaseId: 'pg_waldump-parity' },
        );
      }

      const resetDry = ctx.exec(ctx.candidate.pg_resetwal, ['-n', '-D', pgdata], { timeoutMs: ctx.queryTimeoutMs });
      if (resetDry.status !== 0 || !asUtf8(resetDry.stdout).includes(String(PINNED_REFERENCE.pgControlVersion))) {
        throw new MismatchError(
          `Candidate pg_resetwal -n failed (exit ${resetDry.status}): ${asUtf8(resetDry.stderr)}`,
          { caseId: 'storage-cluster-cli-parity', phaseId: 'pg_resetwal-dry-run' },
        );
      }

      return {
        detail: 'pg_ctl, pg_controldata, pg_checksums (clean+corrupt), pg_waldump, and pg_resetwal --dry-run matched',
        digest: sha256(keys.map(key => `${key}=${candFields[key]}`).join('\n')),
      };
    },
  },
  {
    id: 'storage-pgbench-crash-loop',
    category: 'storage-durability-and-pgdata',
    unit: 'pgbench',
    description: 'Concurrent pgbench transactional workload with mid-flight SIGKILL and double-entry accounting invariant check',
    async run(ctx) {
      return withCandidateServer(ctx, 'pgbench', async server => {
        const ep0 = server.endpoint();
        const initBench = ctx.exec(
          ctx.reference.pgbench,
          ['-i', '-s', '1', '-h', ep0.host, '-p', String(ep0.port), '-U', 'postgres', 'postgres'],
          { timeoutMs: Math.max(ctx.queryTimeoutMs, 300_000) },
        );
        if (initBench.status !== 0) {
          throw new MismatchError(
            `pgbench -i -s 1 failed against candidate (exit ${initBench.status}): ${asUtf8(initBench.stderr)}`,
            { caseId: 'storage-pgbench-crash-loop', phaseId: 'pgbench-init' },
          );
        }
        let priorHistory = 0;
        const iterationDigests: string[] = [];
        for (let iter = 0; iter < 2; iter += 1) {
          const ep = server.endpoint();
          let benchStderr = '';
          const benchProc = spawn(
            ctx.reference.pgbench,
            ['-c', '4', '-j', '2', '-T', '15', '-h', ep.host, '-p', String(ep.port), '-U', 'postgres', 'postgres'],
            { stdio: ['ignore', 'ignore', 'pipe'] },
          );
          benchProc.stderr?.on('data', (chunk: Buffer) => {
            benchStderr = `${benchStderr}${chunk.toString('utf8')}`.slice(-8192);
          });
          const benchDone = new Promise<void>(resolveDone => {
            benchProc.once('exit', () => resolveDone());
            benchProc.once('error', () => resolveDone());
          });
          const progressClient = await server.openClient();
          try {
            const deadline = Date.now() + 10_000;
            while (Date.now() < deadline) {
              const hist = await progressClient.query('SELECT count(*)::int FROM pgbench_history');
              const count = Number(hist.results[0]?.rows[0]?.[0] ?? '0');
              if (hist.ok && count > priorHistory) break;
              await delay(100);
            }
          } finally {
            progressClient.close();
          }
          await server.killHard();
          await Promise.race([benchDone, delay(5000)]);
          if (benchProc.exitCode === null && benchProc.signalCode === null) {
            benchProc.kill('SIGKILL');
            await benchDone;
          }
          await server.start();
          const client = await server.openClient();
          try {
            const check = await client.query(
              [
                'SELECT',
                '(SELECT count(*)::int FROM pgbench_accounts) AS acct_cnt,',
                '(SELECT count(*)::int FROM pgbench_history) AS hist_cnt,',
                '((SELECT sum(abalance) FROM pgbench_accounts) = (SELECT COALESCE(sum(delta), 0) FROM pgbench_history)) AS acct_bal,',
                '((SELECT sum(bbalance) FROM pgbench_branches) = (SELECT COALESCE(sum(delta), 0) FROM pgbench_history)) AS branch_bal,',
                '((SELECT sum(tbalance) FROM pgbench_tellers) = (SELECT COALESCE(sum(delta), 0) FROM pgbench_history)) AS teller_bal',
              ].join(' '),
            );
            if (!check.ok) {
              throw new MismatchError(
                `Post-crash pgbench invariant query failed (iter ${iter}): ${check.error?.message}${benchStderr ? `\npgbench stderr: ${benchStderr.trim()}` : ''}`,
                {
                  caseId: 'storage-pgbench-crash-loop',
                  phaseId: `pgbench-verify-${iter}`,
                },
              );
            }
            const row = check.results[0]?.rows[0];
            const histCount = Number(row?.[1] ?? '0');
            if (
              !row ||
              row[0] !== '100000' ||
              !(histCount > priorHistory) ||
              row[2] !== 't' ||
              row[3] !== 't' ||
              row[4] !== 't'
            ) {
              throw new MismatchError(
                `pgbench accounting invariant violated after SIGKILL iter ${iter}: acct_cnt=${row?.[0]} hist_cnt=${row?.[1]} (prior=${priorHistory}) acct=${row?.[2]} branch=${row?.[3]} teller=${row?.[4]}${benchStderr ? `\npgbench stderr: ${benchStderr.trim()}` : ''}`,
                { caseId: 'storage-pgbench-crash-loop', phaseId: `pgbench-invariant-${iter}` },
              );
            }
            priorHistory = histCount;
            iterationDigests.push(`iter${iter}:acct=100000:bal=t,t,t`);
          } finally {
            client.close();
          }
        }
        return {
          detail: `pgbench concurrent load + 2 mid-flight SIGKILL cycles preserved 100000 accounts, ${priorHistory} committed txns, and 3-table TPC-B balance invariants`,
          digest: sha256(iterationDigests.join('\n')),
        };
      });
    },
  },
  {
    id: 'storage-replication-parity',
    category: 'storage-durability-and-pgdata',
    unit: 'replication',
    description: 'Physical streaming replication (pg_basebackup + hot standby) and logical replication (PUBLICATION/SUBSCRIPTION via pgoutput)',
    async run(ctx) {
      const primaryDir = join(ctx.workDir, 'repl-primary');
      const standbyDir = join(ctx.workDir, 'repl-standby');
      const subscriberDir = join(ctx.workDir, 'repl-subscriber');
      const replArgs = [
        '-c', 'wal_level=logical',
        '-c', 'max_wal_senders=6',
        '-c', 'max_replication_slots=6',
        '-c', 'max_logical_replication_workers=4',
      ];
      const primary = new ManagedPgServer({
        role: 'candidate',
        postgresBin: ctx.candidate.postgres,
        initdbBin: ctx.candidate.initdb,
        pgdata: primaryDir,
        exec: ctx.exec,
        extraArgs: replArgs,
        timeoutMs: ctx.queryTimeoutMs,
      });
      const standby = new ManagedPgServer({
        role: 'candidate',
        postgresBin: ctx.candidate.postgres,
        initdbBin: ctx.candidate.initdb,
        pgdata: standbyDir,
        exec: ctx.exec,
        extraArgs: [...replArgs, '-c', 'hot_standby=on'],
        timeoutMs: ctx.queryTimeoutMs,
      });
      const subscriber = new ManagedPgServer({
        role: 'candidate',
        postgresBin: ctx.candidate.postgres,
        initdbBin: ctx.candidate.initdb,
        pgdata: subscriberDir,
        exec: ctx.exec,
        extraArgs: replArgs,
        timeoutMs: ctx.queryTimeoutMs,
      });
      try {
        primary.initCluster();
        await appendFile(
          join(primaryDir, 'pg_hba.conf'),
          '\nhost replication all 127.0.0.1/32 trust\n',
          'utf8',
        );
        await primary.start();
        const primaryEp = primary.endpoint();

        const backupRes = ctx.exec(
          ctx.reference.pg_basebackup,
          [
            '-h', primaryEp.host,
            '-p', String(primaryEp.port),
            '-U', 'postgres',
            '-D', standbyDir,
            '-R',
            '-X', 'stream',
            '-c', 'fast',
          ],
          { timeoutMs: Math.max(ctx.queryTimeoutMs, 120_000) },
        );
        if (backupRes.status !== 0) {
          throw new MismatchError(
            `pg_basebackup from candidate primary failed (exit ${backupRes.status}): ${asUtf8(backupRes.stderr)}`,
            { caseId: 'storage-replication-parity', phaseId: 'pg_basebackup' },
          );
        }
        await standby.start();

        const pubClient = await primary.openClient();
        const standbyClient = await standby.openClient();
        try {
          for (const sql of [
            'CREATE TABLE repl_phys (id INT PRIMARY KEY, val TEXT NOT NULL)',
            "INSERT INTO repl_phys VALUES (1, 'one'), (2, 'two')",
            "UPDATE repl_phys SET val = 'two-updated' WHERE id = 2",
          ]) {
            const res = await pubClient.query(sql);
            if (!res.ok) {
              throw new MismatchError(`Primary physical replication write failed: ${res.error?.message}`, {
                caseId: 'storage-replication-parity',
                phaseId: 'physical-write',
              });
            }
          }
          const expectedPhys = [
            ['1', 'one'],
            ['2', 'two-updated'],
          ];
          const physDeadline = Date.now() + 15_000;
          let physRows: Array<Array<string | null>> = [];
          while (Date.now() < physDeadline) {
            const res = await standbyClient.query('SELECT id, val FROM repl_phys ORDER BY id');
            if (res.ok) {
              physRows = res.results[0]?.rows ?? [];
              if (JSON.stringify(physRows) === JSON.stringify(expectedPhys)) break;
            }
            await delay(100);
          }
          if (JSON.stringify(physRows) !== JSON.stringify(expectedPhys)) {
            throw new MismatchError(
              `Hot standby did not replay expected rows: got ${JSON.stringify(physRows)}, expected ${JSON.stringify(expectedPhys)}`,
              { caseId: 'storage-replication-parity', phaseId: 'physical-verify' },
            );
          }

          subscriber.initCluster();
          await subscriber.start();
          const subClient = await subscriber.openClient();
          try {
            const schemaSql = 'CREATE TABLE repl_logical (id INT PRIMARY KEY, val TEXT NOT NULL)';
            const r1 = await pubClient.query(schemaSql);
            const r2 = await subClient.query(schemaSql);
            if (!r1.ok || !r2.ok) {
              throw new MismatchError('Failed to create repl_logical table for logical replication', {
                caseId: 'storage-replication-parity',
                phaseId: 'logical-setup',
              });
            }
            const pubRes = await pubClient.query('CREATE PUBLICATION pub_raa FOR TABLE repl_logical');
            if (!pubRes.ok) {
              throw new MismatchError(`CREATE PUBLICATION failed: ${pubRes.error?.message}`, {
                caseId: 'storage-replication-parity',
                phaseId: 'create-publication',
              });
            }
            const connStr = `host=${primaryEp.host} port=${primaryEp.port} user=postgres dbname=postgres`;
            const subRes = await subClient.query(
              `CREATE SUBSCRIPTION sub_raa CONNECTION '${connStr}' PUBLICATION pub_raa`,
            );
            if (!subRes.ok) {
              throw new MismatchError(`CREATE SUBSCRIPTION failed: ${subRes.error?.message}`, {
                caseId: 'storage-replication-parity',
                phaseId: 'create-subscription',
              });
            }
            for (const sql of [
              "INSERT INTO repl_logical VALUES (1, 'alpha'), (2, 'beta'), (3, 'gamma')",
              "UPDATE repl_logical SET val = 'beta-v2' WHERE id = 2",
              'DELETE FROM repl_logical WHERE id = 3',
            ]) {
              const res = await pubClient.query(sql);
              if (!res.ok) {
                throw new MismatchError(`Publisher DML failed: ${res.error?.message}`, {
                  caseId: 'storage-replication-parity',
                  phaseId: 'logical-dml',
                });
              }
            }
            const expectedLogical = [
              ['1', 'alpha'],
              ['2', 'beta-v2'],
            ];
            const logDeadline = Date.now() + 20_000;
            let logRows: Array<Array<string | null>> = [];
            while (Date.now() < logDeadline) {
              const res = await subClient.query('SELECT id, val FROM repl_logical ORDER BY id');
              if (res.ok) {
                logRows = res.results[0]?.rows ?? [];
                if (JSON.stringify(logRows) === JSON.stringify(expectedLogical)) break;
              }
              await delay(100);
            }
            if (JSON.stringify(logRows) !== JSON.stringify(expectedLogical)) {
              throw new MismatchError(
                `Logical subscriber did not converge: got ${JSON.stringify(logRows)}, expected ${JSON.stringify(expectedLogical)}`,
                { caseId: 'storage-replication-parity', phaseId: 'logical-verify' },
              );
            }
            await subClient.query('DROP SUBSCRIPTION sub_raa');
            return {
              detail: 'physical streaming replication (pg_basebackup + hot standby) and logical replication (PUBLICATION/SUBSCRIPTION) verified',
              digest: sha256(JSON.stringify({ phys: physRows, logical: logRows })),
            };
          } finally {
            subClient.close();
          }
        } finally {
          pubClient.close();
          standbyClient.close();
        }
      } finally {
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
    description: 'Buffer-pool eviction stress (shared_buffers=4MB, scale=2, 8 clients), index plan check, and --release throughput floor vs C Postgres 19.0',
    async run(ctx) {
      return withPairedServers(
        ctx,
        'perf',
        async (refServer, candServer) => {
          const refEp = refServer.endpoint();
          const candEp = candServer.endpoint();
          for (const [role, ep] of [
            ['reference', refEp],
            ['candidate', candEp],
          ] as const) {
            const initRes = ctx.exec(
              ctx.reference.pgbench,
              ['-i', '-s', '2', '-h', ep.host, '-p', String(ep.port), '-U', 'postgres', 'postgres'],
              { timeoutMs: Math.max(ctx.queryTimeoutMs, 300_000), isSetup: role === 'reference' },
            );
            if (initRes.status !== 0) {
              const msg = `pgbench -i -s 2 failed on ${role}: ${asUtf8(initRes.stderr)}`;
              if (role === 'reference') throw new SetupError(msg);
              throw new MismatchError(msg, { caseId: 'storage-performance-and-eviction', phaseId: 'pgbench-init' });
            }
          }
          const candClient = await candServer.openClient();
          try {
            const plan = await candClient.query(
              'EXPLAIN (FORMAT JSON) SELECT abalance FROM pgbench_accounts WHERE aid = 42',
            );
            const planText = plan.results[0]?.rows[0]?.[0] ?? '';
            if (!plan.ok || !/Index(?: Only)? Scan/.test(planText)) {
              throw new MismatchError(
                `Expected Index Scan on pgbench_accounts(aid), got: ${planText.slice(0, 400)}`,
                { caseId: 'storage-performance-and-eviction', phaseId: 'index-plan' },
              );
            }
          } finally {
            candClient.close();
          }

          const refRun = ctx.exec(
            ctx.reference.pgbench,
            ['-c', '8', '-j', '2', '-T', '5', '-h', refEp.host, '-p', String(refEp.port), '-U', 'postgres', 'postgres'],
            { timeoutMs: Math.max(ctx.queryTimeoutMs, 120_000), isSetup: true },
          );
          if (refRun.status !== 0) {
            throw new SetupError(`Reference pgbench run failed: ${asUtf8(refRun.stderr)}`);
          }
          const candRun = ctx.exec(
            ctx.reference.pgbench,
            ['-c', '8', '-j', '2', '-T', '5', '-h', candEp.host, '-p', String(candEp.port), '-U', 'postgres', 'postgres'],
            { timeoutMs: Math.max(ctx.queryTimeoutMs, 120_000) },
          );
          if (candRun.status !== 0) {
            throw new MismatchError(`Candidate pgbench eviction run failed: ${asUtf8(candRun.stderr)}`, {
              caseId: 'storage-performance-and-eviction',
              phaseId: 'pgbench-run',
            });
          }
          const refTps = parsePgbenchTps(asUtf8(refRun.stdout));
          const candTps = parsePgbenchTps(asUtf8(candRun.stdout));
          if (ctx.isRelease && refTps > 0 && candTps < refTps * 0.25) {
            throw new MismatchError(
              `Candidate --release throughput (${candTps.toFixed(1)} tps) fell below 0.25x reference C Postgres 19.0 (${refTps.toFixed(1)} tps) under shared_buffers=4MB`,
              { caseId: 'storage-performance-and-eviction', phaseId: 'release-throughput-floor' },
            );
          }

          const verifyClient = await candServer.openClient();
          try {
            const check = await verifyClient.query(
              [
                'SELECT',
                '(SELECT count(*)::int FROM pgbench_accounts) AS acct_cnt,',
                '((SELECT sum(abalance) FROM pgbench_accounts) = (SELECT COALESCE(sum(delta), 0) FROM pgbench_history)) AS acct_bal,',
                '((SELECT sum(bbalance) FROM pgbench_branches) = (SELECT COALESCE(sum(delta), 0) FROM pgbench_history)) AS branch_bal,',
                '((SELECT sum(tbalance) FROM pgbench_tellers) = (SELECT COALESCE(sum(delta), 0) FROM pgbench_history)) AS teller_bal',
              ].join(' '),
            );
            const row = check.results[0]?.rows[0];
            if (!check.ok || !row || row[0] !== '200000' || row[1] !== 't' || row[2] !== 't' || row[3] !== 't') {
              throw new MismatchError(
                `Buffer-eviction pgbench invariant failed: ${JSON.stringify(row)} ${check.error?.message ?? ''}`,
                { caseId: 'storage-performance-and-eviction', phaseId: 'eviction-invariants' },
              );
            }
          } finally {
            verifyClient.close();
          }
          return {
            detail: `shared_buffers=4MB eviction workload (200k accounts, 8 clients, ref=${refTps.toFixed(1)} tps, cand=${candTps.toFixed(1)} tps) passed`,
            digest: sha256('perf-eviction:acct=200000:bal=t,t,t:index-scan'),
          };
        },
        { extraArgs: ['-c', 'shared_buffers=4MB', '-c', 'max_connections=32'] },
      );
    },
  },
]);
