import { resolveCommandPath, spawnWithTimeout, type SpawnWithTimeoutOptions } from '../util/process.js';
import { protectNativeCommand, type NativeConfinement } from './native-confinement.js';
import type { MigrationFlowContext } from '../flow/context.js';

export async function resolveTargetCommandPath(ctx: MigrationFlowContext): Promise<string | undefined> {
  // The protected wrapper constructs its own PATH. Never execute a configured
  // login shell outside that boundary just to obtain a value it would discard.
  if (ctx.nativeConfinement) return undefined;
  return ctx.launcher.getResolvedPath() ?? resolveCommandPath(ctx.config.environment);
}

/** Configured build/test/oracle commands can execute migrated code, including its subprocesses. */
export async function runTargetCommand(
  policy: NativeConfinement | undefined, writableWorktree: string, command: string, args: string[],
  options: SpawnWithTimeoutOptions, extraOutputDirs?: readonly string[],
) {
  if (!policy) return spawnWithTimeout(command, args, options);
  const protectedCommand = await protectNativeCommand(policy, command, args, writableWorktree, extraOutputDirs);
  try {
    const result = await spawnWithTimeout(protectedCommand.command, protectedCommand.args, {
      ...options, env: { ...options.env, ...protectedCommand.env },
    });
    if (result.exitCode === 0 && !result.killed && protectedCommand.promoteCargoSeed) {
      await protectedCommand.promoteCargoSeed();
    }
    return result;
  } finally { await protectedCommand.cleanup(); }
}
