import { spawnWithTimeout, type SpawnWithTimeoutOptions } from '../util/process.js';
import { protectNativeCommand, type NativeConfinement } from './native-confinement.js';

/** Configured build/test/oracle commands can execute migrated code, including its subprocesses. */
export async function runTargetCommand(
  policy: NativeConfinement | undefined, writableWorktree: string, command: string, args: string[],
  options: SpawnWithTimeoutOptions, extraOutputDirs?: readonly string[],
) {
  if (!policy) return spawnWithTimeout(command, args, options);
  const protectedCommand = await protectNativeCommand(policy, command, args, writableWorktree, extraOutputDirs);
  try {
    return await spawnWithTimeout(protectedCommand.command, protectedCommand.args, {
      ...options, env: { ...options.env, ...protectedCommand.env },
    });
  } finally { await protectedCommand.cleanup(); }
}
