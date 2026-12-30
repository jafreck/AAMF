import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MismatchError, SetupError } from '../errors.ts';
import { canonicalizeOutcome, compareOutcomes } from '../pgwire.ts';
import { UPSTREAM_SLT_CORPUS } from '../reference.ts';
import { runSltSuite } from '../slt.ts';
import type { Scenario } from '../types.ts';
import { fileExists, sha256 } from '../util.ts';
import { suitePath, withPairedServers } from './helpers.ts';

interface DifferentialSqlSuite {
  cases: Array<{
    id: string;
    ordered?: boolean;
    statements: string[];
  }>;
}

interface SltManifest {
  commit?: string;
  files?: string[];
  hashes?: Record<string, string>;
}

async function resolveSltFiles(
  assetsDir: string,
  requireUpstream: boolean,
): Promise<Array<{ label: string; fullPath: string }>> {
  const files: Array<{ label: string; fullPath: string }> = [
    { label: 'sqllogictest-core.slt', fullPath: join(assetsDir, 'suites', 'sqllogictest-core.slt') },
  ];
  const corpusDir = join(assetsDir, '.slt-corpus');
  const manifestPath = join(corpusDir, 'manifest.json');
  if (!(await fileExists(manifestPath))) {
    if (requireUpstream) {
      throw new SetupError(
        `Pinned upstream sqllogictest corpus missing at ${manifestPath}; run npm run fetch:postgres-slt`,
      );
    }
    return files;
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as SltManifest;
  if (manifest.commit !== UPSTREAM_SLT_CORPUS.commit || !Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new SetupError(
      `Upstream sqllogictest manifest commit mismatch (expected ${UPSTREAM_SLT_CORPUS.commit}); re-run npm run fetch:postgres-slt`,
    );
  }
  for (const rel of manifest.files) {
    const fullPath = join(corpusDir, rel);
    if (!(await fileExists(fullPath))) {
      throw new SetupError(`Missing staged sqllogictest file ${fullPath}`);
    }
    const expectedHash = manifest.hashes?.[rel];
    if (expectedHash) {
      const actualHash = sha256(await readFile(fullPath));
      if (actualHash !== expectedHash) {
        throw new SetupError(`Corrupted sqllogictest file ${rel}: expected sha256 ${expectedHash}, got ${actualHash}`);
      }
    }
    files.push({ label: rel, fullPath });
  }
  return files;
}

export const SQL_AND_SLT_SCENARIOS: readonly Scenario[] = Object.freeze<Scenario[]>([
  {
    id: 'sql-differential-corpus',
    category: 'sql-and-sqllogictest',
    unit: 'sql',
    description: 'Live C-vs-Rust differential SQL matrix (transactional DDL, savepoints, 3VL, CTEs, windows, JSONB, arrays, SQLSTATEs)',
    async run(ctx) {
      const suite = JSON.parse(await readFile(suitePath(ctx, 'differential-sql.json'), 'utf8')) as DifferentialSqlSuite;
      return withPairedServers(ctx, 'diff-sql', async (refServer, candServer) => {
        const refClient = await refServer.openClient();
        const candClient = await candServer.openClient();
        const trace: string[] = [];
        let count = 0;
        try {
          for (const item of suite.cases) {
            for (let index = 0; index < item.statements.length; index += 1) {
              const sql = item.statements[index];
              count += 1;
              const refOut = await refClient.query(sql);
              const candOut = await candClient.query(sql);
              const diff = compareOutcomes(refOut, candOut, { ordered: Boolean(item.ordered) });
              if (diff) {
                throw new MismatchError(`SQL case ${item.id}[${index}] (${sql}): ${diff}`, {
                  caseId: 'sql-differential-corpus',
                  phaseId: item.id,
                });
              }
              trace.push(
                `${item.id}[${index}]:${sha256(JSON.stringify(canonicalizeOutcome(candOut, { ordered: Boolean(item.ordered) })))}`,
              );
            }
          }
          return {
            detail: `${count} differential SQL statements matched C PostgreSQL 19.0`,
            digest: sha256(trace.join('\n')),
          };
        } finally {
          refClient.close();
          candClient.close();
        }
      });
    },
  },
  {
    id: 'sql-sqllogictest',
    category: 'sql-and-sqllogictest',
    unit: 'slt',
    description: 'Built-in and pinned upstream sqllogictest corpora executed live differentially against C and Rust Postgres',
    async run(ctx) {
      const files = await resolveSltFiles(ctx.assetsDir, ctx.requireUpstreamSlt);
      return withPairedServers(ctx, 'slt', async (refServer, candServer) => {
        const refClient = await refServer.openClient();
        const candClient = await candServer.openClient();
        const fileDigests: string[] = [];
        let totalExecuted = 0;
        try {
          for (const file of files) {
            const content = await readFile(file.fullPath, 'utf8');
            const outcome = await runSltSuite(candClient, content, {
              filename: file.label,
              refClient,
            });
            if (!outcome.ok) {
              throw new MismatchError(outcome.failure ?? `sqllogictest failed in ${file.label}`, {
                caseId: 'sql-sqllogictest',
                phaseId: file.label,
              });
            }
            totalExecuted += outcome.executed;
            fileDigests.push(`${file.label}:${outcome.digest}`);
          }
          return {
            detail: `${totalExecuted} sqllogictest records across ${files.length} file(s) matched`,
            digest: sha256(fileDigests.join('\n')),
          };
        } finally {
          refClient.close();
          candClient.close();
        }
      });
    },
  },
]);
