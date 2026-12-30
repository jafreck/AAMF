import { join } from 'node:path';
import { MismatchError, SetupError } from '../errors.ts';
import type { PgWireClient } from '../pgwire.ts';
import { ManagedPgServer } from '../server.ts';
import type { ExecFn, PgEndpoint, QueryOutcome, ScenarioContext } from '../types.ts';
import { asUtf8 } from '../util.ts';

export function suitePath(ctx: ScenarioContext, name: string): string {
  return join(ctx.assetsDir, 'suites', name);
}

export async function runSqlFile(client: PgWireClient, sqlText: string): Promise<QueryOutcome[]> {
  const statements = sqlText
    .split(';')
    .map(part => part.trim())
    .filter(Boolean);
  const outcomes: QueryOutcome[] = [];
  for (const stmt of statements) {
    outcomes.push(await client.query(stmt));
  }
  return outcomes;
}

export function runPsqlInput(
  exec: ExecFn,
  psqlBin: string,
  endpoint: PgEndpoint,
  sqlInput: string,
  options: { database?: string; timeoutMs: number; isSetup?: boolean; caseId?: string; phaseId?: string },
): string {
  const result = exec(
    psqlBin,
    [
      '-X',
      '-v',
      'ON_ERROR_STOP=1',
      '-h',
      endpoint.host,
      '-p',
      String(endpoint.port),
      '-U',
      'postgres',
      '-d',
      options.database ?? 'postgres',
    ],
    {
      input: sqlInput,
      timeoutMs: options.timeoutMs,
      isSetup: options.isSetup,
    },
  );
  if (result.status !== 0) {
    const detail = `${asUtf8(result.stderr)} ${asUtf8(result.stdout)}`.trim();
    if (options.isSetup) throw new SetupError(`psql failed (exit ${result.status}): ${detail}`);
    throw new MismatchError(`psql failed (exit ${result.status}): ${detail}`, {
      caseId: options.caseId,
      phaseId: options.phaseId,
    });
  }
  return asUtf8(result.stdout);
}

export async function withCandidateServer<T>(
  ctx: ScenarioContext,
  label: string,
  fn: (server: ManagedPgServer) => Promise<T>,
  options: {
    initArgs?: readonly string[];
    extraArgs?: readonly string[];
    password?: string;
    extraEnv?: NodeJS.ProcessEnv;
    skipInit?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<T> {
  const server = new ManagedPgServer({
    role: 'candidate',
    postgresBin: ctx.candidate.postgres,
    initdbBin: ctx.candidate.initdb,
    pgdata: join(ctx.workDir, `${label}-data`),
    exec: ctx.exec,
    password: options.password,
    extraArgs: options.extraArgs,
    extraEnv: options.extraEnv,
    timeoutMs: options.timeoutMs ?? ctx.queryTimeoutMs,
  });
  try {
    if (!options.skipInit) server.initCluster(options.initArgs);
    await server.start();
    return await fn(server);
  } finally {
    await server.stop();
  }
}

export async function withPairedServers<T>(
  ctx: ScenarioContext,
  label: string,
  fn: (refServer: ManagedPgServer, candServer: ManagedPgServer) => Promise<T>,
  options: {
    extraArgs?: readonly string[];
    timeoutMs?: number;
    refSocketDir?: string;
    candSocketDir?: string;
  } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? ctx.queryTimeoutMs;
  const refServer = new ManagedPgServer({
    role: 'reference',
    postgresBin: ctx.reference.postgres,
    initdbBin: ctx.reference.initdb,
    pgdata: join(ctx.workDir, `ref-${label}-data`),
    exec: ctx.exec,
    socketDir: options.refSocketDir,
    extraArgs: options.extraArgs,
    timeoutMs,
  });
  const candServer = new ManagedPgServer({
    role: 'candidate',
    postgresBin: ctx.candidate.postgres,
    initdbBin: ctx.candidate.initdb,
    pgdata: join(ctx.workDir, `cand-${label}-data`),
    exec: ctx.exec,
    socketDir: options.candSocketDir,
    extraArgs: options.extraArgs,
    timeoutMs,
  });
  try {
    refServer.initCluster();
    candServer.initCluster();
    await refServer.start();
    await candServer.start();
    return await fn(refServer, candServer);
  } finally {
    await candServer.stop();
    await refServer.stop();
  }
}
