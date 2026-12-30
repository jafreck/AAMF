import { type PgWireClient, canonicalizeOutcome, compareOutcomes } from './pgwire.ts';
import { sha256 } from './util.ts';

export const DEFAULT_FUZZ_SEED = 19002026;

const PLAN_TOGGLES: ReadonlyArray<readonly [string, string]> = [
  ['no-seqscan', 'SET LOCAL enable_seqscan = off'],
  ['no-indexscan', 'SET LOCAL enable_indexscan = off; SET LOCAL enable_bitmapscan = off'],
  ['no-hashjoin', 'SET LOCAL enable_hashjoin = off'],
  ['no-mergejoin', 'SET LOCAL enable_mergejoin = off'],
  ['no-nestloop', 'SET LOCAL enable_nestloop = off'],
  ['no-hashagg', 'SET LOCAL enable_hashagg = off'],
];

export function createPrng(seed: number): () => number {
  let state = (seed >>> 0) || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)];
}

function intBetween(rand: () => number, min: number, max: number): number {
  return min + Math.floor(rand() * (max - min + 1));
}

function randomPredicate(rand: () => number, alias = 't0'): string {
  const atoms = [
    `${alias}.a > ${intBetween(rand, -10, 20)}`,
    `${alias}.a <= ${intBetween(rand, -5, 25)}`,
    `${alias}.b IS NULL`,
    `${alias}.b IS NOT NULL`,
    `${alias}.b = ${intBetween(rand, 0, 10)}`,
    `${alias}.c LIKE '${pick(rand, ['a%', '%b%', 'x%', '%', ''])}'`,
    `${alias}.d = ${pick(rand, ['TRUE', 'FALSE'])}`,
    `${alias}.amt >= ${intBetween(rand, -20, 50)}.50`,
    `NULLIF(${alias}.a, ${intBetween(rand, 0, 5)}) IS DISTINCT FROM ${alias}.b`,
    `(${alias}.a + COALESCE(${alias}.b, 0)) % 4 = ${intBetween(rand, 0, 3)}`,
  ];
  const left = pick(rand, atoms);
  const right = pick(rand, atoms);
  const op = pick(rand, ['AND', 'OR']);
  return rand() < 0.3 ? left : `(${left} ${op} ${right})`;
}

export type FuzzQuery =
  | { id: string; kind: 'tlp'; predicate: string; baseSql: string; partSql: string }
  | { id: string; kind: 'norec'; predicate: string; optimizedSql: string; unoptimizedSql: string }
  | { id: string; kind: 'plan-equiv'; sql: string }
  | { id: string; kind: 'differential'; ordered: boolean; sql: string };

export interface FuzzWorkload {
  seed: number;
  setup: string[];
  queries: FuzzQuery[];
  dmlSteps: string[];
}

export function generateFuzzWorkload(seed: number, queryCount = 80): FuzzWorkload {
  const rand = createPrng(seed);
  const setup: string[] = [
    'DROP TABLE IF EXISTS fuzz_t2, fuzz_t1, fuzz_t0',
    'CREATE TABLE fuzz_t0 (id INT PRIMARY KEY, a INT, b INT, c TEXT, d BOOLEAN, amt NUMERIC(10,2), meta JSONB)',
    'CREATE TABLE fuzz_t1 (id INT PRIMARY KEY, ref_id INT, weight INT, tag TEXT, scores INT[])',
    'CREATE TABLE fuzz_t2 (id INT PRIMARY KEY, parent_id INT, label TEXT)',
    'CREATE INDEX fuzz_t0_a_idx ON fuzz_t0 (a)',
    'CREATE INDEX fuzz_t0_b_idx ON fuzz_t0 (b)',
    'CREATE INDEX fuzz_t1_ref_idx ON fuzz_t1 (ref_id)',
    'CREATE INDEX fuzz_t2_parent_idx ON fuzz_t2 (parent_id)',
  ];
  const tags = ['alpha', 'beta', 'gamma', 'delta', 'ab', 'xb', ''];
  for (let id = 1; id <= 36; id += 1) {
    const a = rand() < 0.15 ? 'NULL' : String(intBetween(rand, -10, 25));
    const b = rand() < 0.25 ? 'NULL' : String(intBetween(rand, 0, 10));
    const c = rand() < 0.15 ? 'NULL' : `'${pick(rand, tags)}'`;
    const d = rand() < 0.15 ? 'NULL' : pick(rand, ['TRUE', 'FALSE']);
    const amt = rand() < 0.15 ? 'NULL' : `${intBetween(rand, -25, 60)}.${intBetween(rand, 10, 99)}`;
    const meta = `'{"k":${id % 5},"flag":${id % 2 === 0}}'::jsonb`;
    setup.push(`INSERT INTO fuzz_t0 VALUES (${id}, ${a}, ${b}, ${c}, ${d}, ${amt}, ${meta})`);
  }
  for (let id = 1; id <= 28; id += 1) {
    const refId = rand() < 0.2 ? 'NULL' : String(intBetween(rand, 1, 40));
    const weight = rand() < 0.2 ? 'NULL' : String(intBetween(rand, -5, 25));
    const tag = rand() < 0.2 ? 'NULL' : `'${pick(rand, tags)}'`;
    const scores = `ARRAY[${intBetween(rand, 1, 5)}, ${intBetween(rand, 6, 10)}]`;
    setup.push(`INSERT INTO fuzz_t1 VALUES (${id}, ${refId}, ${weight}, ${tag}, ${scores})`);
  }
  for (let id = 1; id <= 18; id += 1) {
    const parentId = rand() < 0.2 ? 'NULL' : String(intBetween(rand, 1, 20));
    const label = `'${pick(rand, tags)}'`;
    setup.push(`INSERT INTO fuzz_t2 VALUES (${id}, ${parentId}, ${label})`);
  }
  setup.push('ANALYZE fuzz_t0', 'ANALYZE fuzz_t1', 'ANALYZE fuzz_t2');

  const queries: FuzzQuery[] = [];
  for (let index = 0; index < queryCount; index += 1) {
    const pred = randomPredicate(rand, 't0');
    const kind = index % 8;
    if (kind === 0) {
      queries.push({
        id: `fuzz-tlp-${index}`,
        kind: 'tlp',
        predicate: pred,
        baseSql: 'SELECT t0.id, t0.a, t0.b FROM fuzz_t0 t0 ORDER BY t0.id',
        partSql: [
          `SELECT t0.id, t0.a, t0.b FROM fuzz_t0 t0 WHERE (${pred})`,
          `UNION ALL SELECT t0.id, t0.a, t0.b FROM fuzz_t0 t0 WHERE NOT (${pred})`,
          `UNION ALL SELECT t0.id, t0.a, t0.b FROM fuzz_t0 t0 WHERE (${pred}) IS NULL`,
        ].join(' '),
      });
    } else if (kind === 1) {
      queries.push({
        id: `fuzz-norec-${index}`,
        kind: 'norec',
        predicate: pred,
        optimizedSql: `SELECT COUNT(*)::int AS cnt FROM fuzz_t0 t0 WHERE ${pred}`,
        unoptimizedSql: `SELECT COALESCE(SUM(CASE WHEN ${pred} THEN 1 ELSE 0 END), 0)::int AS cnt FROM fuzz_t0 t0`,
      });
    } else if (kind === 2) {
      const joinKind = pick(rand, ['INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'FULL OUTER JOIN']);
      queries.push({
        id: `fuzz-plan-join-${index}`,
        kind: 'plan-equiv',
        sql: `SELECT t0.id AS id0, t1.id AS id1, t0.a, t1.weight FROM fuzz_t0 t0 ${joinKind} fuzz_t1 t1 ON t0.id = t1.ref_id WHERE ${pred} OR t1.weight > 10 ORDER BY 1 NULLS LAST, 2 NULLS LAST`,
      });
    } else if (kind === 3) {
      queries.push({
        id: `fuzz-plan-agg-${index}`,
        kind: 'plan-equiv',
        sql: `SELECT COALESCE(t0.c, '<null>') AS grp, COUNT(*)::int AS c, SUM(COALESCE(t0.a, 0))::int AS s, MIN(t0.amt) AS min_amt FROM fuzz_t0 t0 WHERE ${pred} GROUP BY 1 HAVING COUNT(*) >= 1 ORDER BY 1`,
      });
    } else if (kind === 4) {
      const subOp = pick(rand, ['EXISTS', 'NOT EXISTS']);
      queries.push({
        id: `fuzz-subquery-${index}`,
        kind: 'differential',
        ordered: true,
        sql: `SELECT t0.id, t0.a FROM fuzz_t0 t0 WHERE ${pred} AND ${subOp} (SELECT 1 FROM fuzz_t1 t1 WHERE t1.ref_id = t0.id AND t1.weight IS NOT NULL) ORDER BY t0.id NULLS FIRST LIMIT 15`,
      });
    } else if (kind === 5) {
      queries.push({
        id: `fuzz-in-null-${index}`,
        kind: 'differential',
        ordered: true,
        sql: `SELECT DISTINCT t0.id, t0.b FROM fuzz_t0 t0 WHERE t0.b ${pick(rand, ['IN', 'NOT IN'])} (SELECT t1.weight FROM fuzz_t1 t1 WHERE t1.id <= 10) ORDER BY t0.id NULLS LAST`,
      });
    } else if (kind === 6) {
      queries.push({
        id: `fuzz-window-lateral-${index}`,
        kind: 'differential',
        ordered: true,
        sql: `SELECT t0.id, l.mw, ROW_NUMBER() OVER (PARTITION BY t0.d ORDER BY t0.a DESC, t0.id) rn FROM fuzz_t0 t0 LEFT JOIN LATERAL (SELECT MAX(weight) mw FROM fuzz_t1 WHERE ref_id = t0.id) l ON TRUE WHERE ${pred} ORDER BY 1 LIMIT 20`,
      });
    } else {
      queries.push({
        id: `fuzz-grouping-sets-${index}`,
        kind: 'differential',
        ordered: true,
        sql: `SELECT t0.d, t0.c, COUNT(*)::int AS cnt, SUM(COALESCE(t0.a, 0))::int AS total FROM fuzz_t0 t0 WHERE ${pred} GROUP BY GROUPING SETS ((t0.d, t0.c), (t0.d), ()) ORDER BY 1 NULLS FIRST, 2 NULLS FIRST`,
      });
    }
  }

  const dmlSteps = [
    'BEGIN',
    'SAVEPOINT sp_fuzz',
    "INSERT INTO fuzz_t0 VALUES (900, 7, 3, 'delta', TRUE, 12.34, '{\"k\":1}'::jsonb) RETURNING id, a, c",
    'UPDATE fuzz_t0 SET a = COALESCE(a, 0) + 1 WHERE id IN (1, 2, 900) RETURNING id, a',
    'DELETE FROM fuzz_t0 WHERE id = 900 RETURNING id',
    'ROLLBACK TO SAVEPOINT sp_fuzz',
    'SELECT COUNT(*)::int AS cnt, SUM(COALESCE(a, 0))::int AS total FROM fuzz_t0',
    'COMMIT',
  ];

  return { seed, setup, queries, dmlSteps };
}

function multisetKey(rows: ReadonlyArray<ReadonlyArray<string | null>>): string[] {
  return rows.map(row => JSON.stringify(row)).sort();
}

export interface FuzzerRunOutcome {
  ok: boolean;
  executed: number;
  seed: number;
  digest: string;
  failure?: string;
}

export async function runDifferentialFuzzer(
  refClient: PgWireClient,
  candClient: PgWireClient,
  options: { seed?: number; queryCount?: number } = {},
): Promise<FuzzerRunOutcome> {
  const seed = options.seed ?? DEFAULT_FUZZ_SEED;
  const queryCount = options.queryCount ?? 80;
  const workload = generateFuzzWorkload(seed, queryCount);
  const digests: string[] = [];
  for (const stmt of workload.setup) {
    const refRes = await refClient.query(stmt);
    const candRes = await candClient.query(stmt);
    const diff = compareOutcomes(refRes, candRes, { checkTags: false });
    if (diff) {
      return { ok: false, executed: 0, seed, digest: '', failure: `Fuzzer setup failed on "${stmt}": ${diff}` };
    }
  }
  let executed = 0;
  for (const item of workload.queries) {
    executed += 1;
    if (item.kind === 'tlp') {
      const baseRef = await refClient.query(item.baseSql);
      const baseCand = await candClient.query(item.baseSql);
      const baseDiff = compareOutcomes(baseRef, baseCand, { ordered: true });
      if (baseDiff) return { ok: false, executed, seed, digest: '', failure: `${item.id} base mismatch: ${baseDiff}` };
      const partCand = await candClient.query(item.partSql);
      if (!partCand.ok) {
        return {
          ok: false,
          executed,
          seed,
          digest: '',
          failure: `${item.id} TLP partitioned query failed: [${partCand.error?.sqlstate}] ${partCand.error?.message}`,
        };
      }
      const expectedSet = multisetKey(baseCand.results[0]?.rows ?? []);
      const actualSet = multisetKey(partCand.results[0]?.rows ?? []);
      if (JSON.stringify(expectedSet) !== JSON.stringify(actualSet)) {
        return {
          ok: false,
          executed,
          seed,
          digest: '',
          failure: `${item.id} TLP invariant violated for predicate (${item.predicate}): base=${expectedSet.length} rows vs partitioned=${actualSet.length} rows`,
        };
      }
      const partRef = await refClient.query(item.partSql);
      const partDiff = compareOutcomes(partRef, partCand, { ordered: false });
      if (partDiff) {
        return { ok: false, executed, seed, digest: '', failure: `${item.id} TLP cross-engine mismatch: ${partDiff}` };
      }
      digests.push(sha256(JSON.stringify(canonicalizeOutcome(partCand, { ordered: false }))));
    } else if (item.kind === 'norec') {
      const optCand = await candClient.query(item.optimizedSql);
      const unoptCand = await candClient.query(item.unoptimizedSql);
      const internalDiff = compareOutcomes(optCand, unoptCand, { ordered: true });
      if (internalDiff) {
        return {
          ok: false,
          executed,
          seed,
          digest: '',
          failure: `${item.id} NoREC invariant violated for (${item.predicate}): ${internalDiff}`,
        };
      }
      const optRef = await refClient.query(item.optimizedSql);
      const crossDiff = compareOutcomes(optRef, optCand, { ordered: true });
      if (crossDiff) {
        return { ok: false, executed, seed, digest: '', failure: `${item.id} NoREC cross-engine mismatch: ${crossDiff}` };
      }
      digests.push(sha256(JSON.stringify(canonicalizeOutcome(optCand, { ordered: true }))));
    } else if (item.kind === 'plan-equiv') {
      const refDefault = await refClient.query(item.sql);
      const candDefault = await candClient.query(item.sql);
      const baseDiff = compareOutcomes(refDefault, candDefault, { ordered: true });
      if (baseDiff) {
        return { ok: false, executed, seed, digest: '', failure: `${item.id} default plan mismatch: ${baseDiff}` };
      }
      for (const [toggleName, toggleSql] of PLAN_TOGGLES) {
        await candClient.query('BEGIN');
        try {
          const setRes = await candClient.query(toggleSql);
          if (!setRes.ok) {
            return {
              ok: false,
              executed,
              seed,
              digest: '',
              failure: `${item.id} plan toggle ${toggleName} failed: [${setRes.error?.sqlstate}] ${setRes.error?.message}`,
            };
          }
          const forcedCand = await candClient.query(item.sql);
          const planDiff = compareOutcomes(candDefault, forcedCand, { ordered: true });
          if (planDiff) {
            return {
              ok: false,
              executed,
              seed,
              digest: '',
              failure: `${item.id} plan-equivalence mismatch under ${toggleName}: ${planDiff}`,
            };
          }
        } finally {
          await candClient.query('ROLLBACK');
        }
      }
      digests.push(sha256(JSON.stringify(canonicalizeOutcome(candDefault, { ordered: true }))));
    } else {
      const refRes = await refClient.query(item.sql);
      const candRes = await candClient.query(item.sql);
      const diff = compareOutcomes(refRes, candRes, { ordered: item.ordered });
      if (diff) {
        return { ok: false, executed, seed, digest: '', failure: `${item.id} differential mismatch: ${diff}` };
      }
      digests.push(sha256(JSON.stringify(canonicalizeOutcome(candRes, { ordered: item.ordered }))));
    }
  }
  for (const stmt of workload.dmlSteps) {
    executed += 1;
    const refRes = await refClient.query(stmt);
    const candRes = await candClient.query(stmt);
    const diff = compareOutcomes(refRes, candRes, { ordered: false });
    if (diff) {
      return { ok: false, executed, seed, digest: '', failure: `Fuzzer DML step "${stmt}" mismatch: ${diff}` };
    }
    digests.push(sha256(JSON.stringify(canonicalizeOutcome(candRes, { ordered: false }))));
  }
  return { ok: true, executed, seed, digest: sha256(digests.join('\n')) };
}
