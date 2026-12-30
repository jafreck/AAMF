import { join } from 'node:path';
import { MismatchError, SetupError } from '../errors.ts';
import { type CompareOptions, type PgWireClient, compareOutcomes } from '../pgwire.ts';
import { ManagedPgServer } from '../server.ts';
import type { ExecFn, PgEndpoint, QueryOutcome, ScenarioContext } from '../types.ts';
import { asUtf8 } from '../util.ts';

export function suitePath(ctx: ScenarioContext, name: string): string {
  return join(ctx.assetsDir, 'suites', name);
}

export async function runSqlFile(client: PgWireClient, sqlText: string): Promise<QueryOutcome[]> {
  const outcomes: QueryOutcome[] = [];
  for (const stmt of sqlText.split(';').map(part => part.trim()).filter(Boolean)) {
    outcomes.push(await client.query(stmt));
  }
  return outcomes;
}

export async function mustQuery(
  client: PgWireClient,
  sql: string,
  caseId: string,
  phaseId: string,
  role: 'reference' | 'candidate' = 'candidate',
): Promise<QueryOutcome> {
  const res = await client.query(sql);
  if (!res.ok) {
    const msg = `${role} query failed in ${phaseId} ("${sql.slice(0, 80)}"): [${res.error?.sqlstate}] ${res.error?.message}`;
    if (role === 'reference') throw new SetupError(msg);
    throw new MismatchError(msg, { caseId, phaseId });
  }
  return res;
}

export function mustExec(
  exec: ExecFn,
  command: string,
  args: string[],
  opts: { timeoutMs: number; caseId: string; phaseId: string; isSetup?: boolean; input?: string },
): string {
  const res = exec(command, args, { timeoutMs: opts.timeoutMs, isSetup: opts.isSetup, input: opts.input });
  if (res.status !== 0) {
    const detail = `${asUtf8(res.stderr)} ${asUtf8(res.stdout)}`.trim();
    const msg = `${command} failed in ${opts.phaseId} (exit ${res.status}): ${detail}`;
    if (opts.isSetup) throw new SetupError(msg);
    throw new MismatchError(msg, { caseId: opts.caseId, phaseId: opts.phaseId });
  }
  return asUtf8(res.stdout);
}

export async function assertDiffQuery(
  refClient: PgWireClient,
  candClient: PgWireClient,
  sql: string,
  caseId: string,
  phaseId: string,
  options: CompareOptions & { copyInData?: string; copyFailReason?: string } = { ordered: true },
): Promise<QueryOutcome> {
  const queryOpts = { copyInData: options.copyInData, copyFailReason: options.copyFailReason };
  const refOut = await refClient.query(sql, queryOpts);
  const candOut = await candClient.query(sql, queryOpts);
  const diff = compareOutcomes(refOut, candOut, options);
  if (diff) throw new MismatchError(`${phaseId} mismatch: ${diff}`, { caseId, phaseId });
  return candOut;
}

export function runPsqlInput(
  exec: ExecFn,
  psqlBin: string,
  endpoint: PgEndpoint,
  sqlInput: string,
  options: { database?: string; timeoutMs: number; isSetup?: boolean; caseId: string; phaseId: string },
): string {
  return mustExec(
    exec,
    psqlBin,
    ['-X', '-v', 'ON_ERROR_STOP=1', '-h', endpoint.host, '-p', String(endpoint.port), '-U', 'postgres', '-d', options.database ?? 'postgres'],
    { ...options, input: sqlInput },
  );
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
  options: { extraArgs?: readonly string[]; timeoutMs?: number; refSocketDir?: string; candSocketDir?: string } = {},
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
