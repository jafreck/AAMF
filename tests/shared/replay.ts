import { lstatSync } from 'node:fs';
import { mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { executeWithRetry } from '@cadre-dev/framework/graph';
import { z } from 'zod';
import { buildPrompt } from '../../src/agents/prompt.ts';
import { resolveModelRoute, ROLES } from '../../src/agents/roles.ts';
import type { Spec } from '../../src/config.ts';
import {
  path,
  ResponseCorrection,
  SemanticCorrection,
  type Accounting,
  type AgentAssignment,
  type AgentResult,
  type Dispatch,
  type DispatchEnvironment,
  type Environment,
  type Usage,
} from '../../src/contracts.ts';
import { containsPath } from '../../src/platform.ts';

const count = z.int().nonnegative().optional();
const fixtureSchema = z.strictObject({
  result: z.unknown(),
  files: z.record(path, z.string().nullable()).default({}),
  usage: z.strictObject({
    input: count,
    output: count,
    cacheRead: count,
    cacheWrite: count,
    cost: z.number().nonnegative().optional(),
  }).prefault({}),
});

export interface ReplayDispatchOptions {
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export async function loadReplay(dir: string, key: string) {
  return fixtureSchema.parse(JSON.parse(await readFile(join(dir, `${key}.json`), 'utf8')));
}

function assertNoSymlinkSegments(root: string, relPath: string): void {
  let cursor = root;
  for (const segment of relPath.split('/')) {
    cursor = join(cursor, segment);
    const info = lstatSync(cursor, { throwIfNoEntry: false });
    if (!info) return;
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to modify symlink in replay workspace: ${relPath}`);
    }
  }
}

export async function applyReplay(
  env: Environment,
  spec: Spec,
  replayDir: string,
  files: Record<string, string | null>,
): Promise<void> {
  if (!Object.keys(files).length) return;
  if (!lstatSync(env.cwd).isDirectory()) throw new Error('Invalid replay workspace root');
  const [root, source] = await Promise.all([realpath(env.cwd), realpath(env.sourceRoot)]);
  for (const protectedPath of [source, spec.target.path, replayDir]) {
    const canonicalPath = lstatSync(protectedPath, { throwIfNoEntry: false })
      ? await realpath(protectedPath)
      : resolve(protectedPath);
    if (containsPath(root, canonicalPath) || containsPath(canonicalPath, root)) {
      throw new Error('Replay workspace overlaps protected inputs');
    }
  }
  if (containsPath(root, resolve(spec.stateDir))) throw new Error('Replay workspace contains run state');
  for (const [name, contents] of Object.entries(files)) {
    env.signal.throwIfAborted();
    assertNoSymlinkSegments(root, name);
    const file = join(root, name);
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (contents === null) {
      if (entry) await unlink(file);
    } else {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, contents);
    }
  }
}

function simulatedUsage(usage: Usage): Usage {
  return {
    ...usage,
    coverage: usage.input !== undefined && usage.output !== undefined
      ? 'complete'
      : usage.input !== undefined || usage.output !== undefined
        ? 'partial'
        : 'unknown',
    ...(usage.cost !== undefined && { costSource: 'simulated' }),
  };
}

function asCorrection(error: unknown): ResponseCorrection {
  if (error instanceof ResponseCorrection) return error;
  if (error instanceof z.ZodError) {
    const fields = error.issues.map(item => `${item.path.join('.') || 'response'}: ${item.message}`);
    return new ResponseCorrection(`Invalid agent response schema: ${fields.join('; ')}`);
  }
  throw error;
}

export function createReplayDispatch(
  spec: Spec,
  replayDir: string,
  options?: ReplayDispatchOptions,
): Dispatch {
  const { agents } = spec;
  const resolvedReplayDir = resolve(replayDir);

  return async (
    assignment: AgentAssignment,
    env: DispatchEnvironment,
    accounting: Accounting,
  ): Promise<AgentResult> => {
    env.signal.throwIfAborted();
    const route = resolveModelRoute(agents, assignment);
    let schemaError: string | undefined;
    let built = buildPrompt(spec, assignment);

    const runAttempt = async (): Promise<AgentResult> => {
      const modelLabel = route.model ?? 'replay:default';
      const activeId = accounting.start(modelLabel, built.promptHash);
      let usage: Usage = { coverage: 'unknown' };
      let failure: string | undefined;

      try {
        const fixture = await loadReplay(resolvedReplayDir, built.promptHash);
        usage = simulatedUsage(fixture.usage);
        if (!ROLES[assignment.role].grants.write && Object.keys(fixture.files).length > 0) {
          throw new Error(`Read-only role ${assignment.role} cannot write replay files`);
        }
        let parsed: AgentResult;
        try {
          parsed = built.schema.parse(fixture.result);
          await env.validateResponse?.(parsed);
        } catch (error) {
          const corr = asCorrection(error);
          schemaError = corr.message;
          throw corr;
        }
        await applyReplay(env, spec, resolvedReplayDir, fixture.files);
        return parsed;
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        accounting.finish(activeId, usage, failure);
      }
    };

    const outcome = await executeWithRetry(runAttempt, {
      maxAttempts: 1 + agents.schemaRetries,
      maxInfraRetries: 0,
      isTransient: () => false,
      shouldRetry: cause => cause instanceof ResponseCorrection && !(cause instanceof SemanticCorrection),
      onRetry: event => {
        if (!event.infra) built = buildPrompt(spec, assignment, schemaError);
      },
      sleep: options?.sleep,
    }, env.signal);
    env.signal.throwIfAborted();
    return outcome.value;
  };
}
