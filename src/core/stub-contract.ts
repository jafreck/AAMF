import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { MigrationTask } from '../agents/types.js';
import type { MigrationFlowContext } from '../flow/context.js';
import type { IsolatedTaskWorkspace } from './isolated-workspace.js';
import { RecoveryAnchorIntegrityError } from './target-change-set.js';
import { isPathInsideRoot } from '../util/fs.js';
import { runTargetCommand } from './run-target-command.js';

const signatures = z.record(z.string().min(1), z.string().trim().min(1));
const reportSchema = z.object({ version: z.literal(1), taskId: z.string().min(1), modules: z.record(z.string().min(1), signatures) }).strict();
export interface StubContract {
  taskId: string;
  originTreeOid: string;
  witness?: { sha256: string; modules: Record<string, Record<string, string>> };
}

/** The oracle is an operator-pinned, external program, not a command or a
 * signature report supplied by the candidate. Run its exact bytes privately. */
export async function captureStubContract(
  ctx: MigrationFlowContext, task: MigrationTask, workspace: IsolatedTaskWorkspace, tree: string, signal: AbortSignal,
): Promise<StubContract> {
  const proof: StubContract = { taskId: task.id, originTreeOid: tree };
  const registration = ctx.config.oracle?.stubContractWitnesses?.[task.id];
  if (!registration) return proof;
  const program = await realpath(resolve(ctx.projectRoot, registration.program));
  for (const managed of [ctx.config.target.outputPath, ctx.paths.root]) {
    if (isPathInsideRoot(await realpath(managed), program)) throw new RecoveryAnchorIntegrityError(`Stub witness for ${task.id} must be outside the managed target and runtime state.`);
  }
  const source = await readFile(program);
  if (createHash('sha256').update(source).digest('hex') !== registration.sha256) {
    throw new RecoveryAnchorIntegrityError(`Stub contract witness digest mismatch for ${task.id}; restore the pinned verifier.`);
  }
  const files = [...new Set([...task.targetFiles, ...(task.facadeFiles ?? [])].map(path => {
    const abs = resolve(ctx.config.target.outputPath, path);
    if (!isPathInsideRoot(ctx.config.target.outputPath, abs)) throw new Error(`Stub module outside target: ${path}`);
    return relative(ctx.config.target.outputPath, abs).replaceAll('\\', '/');
  }))].sort();
  if (!files.length) throw new RecoveryAnchorIntegrityError(`No declared module coverage for stub contract ${task.id}.`);
  const root = join(ctx.paths.stateDir, 'stub-contract-verifiers');
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'check-'));
  try {
    const executable = join(dir, 'verifier.mjs');
    await writeFile(executable, source, { flag: 'wx', mode: 0o600 });
    const result = await ctx.buildLimiter(() => runTargetCommand(ctx.nativeConfinement, workspace.targetDir, process.execPath, [executable], {
      cwd: workspace.targetDir, signal, timeout: ctx.config.oracle?.timeout ?? (ctx.config.execution.commandTimeout || ctx.config.agent.timeout),
      env: { ...process.env, AAMF_TARGET_PATH: workspace.targetDir, AAMF_STUB_TASK_ID: task.id, AAMF_STUB_MODULES: JSON.stringify(files) },
    }, [dir]));
    if (await workspace.captureTree() !== tree) throw new RecoveryAnchorIntegrityError(`Stub witness modified managed files for ${task.id}; refusing validation.`);
    if (result.killed || result.exitCode !== 0) throw new RecoveryAnchorIntegrityError(`Compiler/consumer witness failed for ${task.id}: ${result.stderr.slice(0, 800)}`);
    if (Buffer.byteLength(result.stdout) > 1_048_576) throw new RecoveryAnchorIntegrityError(`Oversized stub contract witness for ${task.id}.`);
    const report = reportSchema.parse(JSON.parse(result.stdout));
    if (report.taskId !== task.id || JSON.stringify(Object.keys(report.modules).sort()) !== JSON.stringify(files) ||
        !Object.values(report.modules).some(module => Object.keys(module).length)) {
      throw new RecoveryAnchorIntegrityError(`Incomplete compiler/consumer signature witness for ${task.id}.`);
    }
    proof.witness = { sha256: registration.sha256, modules: report.modules };
    return proof;
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export function preservesStubContract(required: StubContract, candidate: StubContract): boolean {
  if (candidate.originTreeOid === required.originTreeOid) return true;
  const original = required.witness, next = candidate.witness;
  if (!original || !next || original.sha256 !== next.sha256 || required.taskId !== candidate.taskId) return false;
  return Object.entries(original.modules).every(([module, exports]) => Object.entries(exports).every(
    ([symbol, signature]) => Object.hasOwn(next.modules[module] ?? {}, symbol) && next.modules[module]![symbol] === signature,
  ));
}
