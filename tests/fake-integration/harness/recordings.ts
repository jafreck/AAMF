import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { agentJob, path, role, type AgentJobId, type Assignment, type CheckedDispatch, type Role } from '../../../src/contracts.ts';
import { applyReplay } from '../../../src/agents/replay.ts';
import { materialize, sha256 } from '../../../src/agents/roles.ts';
import { simulated } from '../../../src/agents/usage.ts';
import type { Spec } from '../../../src/spec.ts';

const count = z.int().nonnegative().optional();
export const usageSchema = z.strictObject({
  input: count,
  output: count,
  cacheRead: count,
  cacheWrite: count,
  cost: z.number().nonnegative().optional(),
}).refine(u => u.input === undefined || (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) <= u.input).prefault({});

export const suiteManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  name: z.string().min(1),
  sourceLanguage: z.string().min(1),
  targetLanguage: z.string().min(1),
  matching: z.enum(['promptHash', 'semantic']).default('semantic'),
  capturedAt: z.string().min(1).optional(),
  runtime: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  notes: z.string().optional(),
});

export const recordedStepSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  match: z.strictObject({
    role,
    job: agentJob.optional(),
    stage: z.int().positive().optional(),
    scope: z.array(z.string()).default([]),
    promptHash: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  result: z.unknown(),
  files: z.record(path, z.string().nullable()).default({}),
  usage: usageSchema,
});

export type SuiteManifest = z.infer<typeof suiteManifestSchema>;
export type RecordedStep = z.infer<typeof recordedStepSchema>;

export interface LoadedRecordingSuite {
  readonly manifest: SuiteManifest;
  readonly steps: readonly RecordedStep[];
  readonly byHash: ReadonlyMap<string, RecordedStep>;
  dispatch(spec: Spec): CheckedDispatch;
}

function semanticKey(input: { role: Role; job?: AgentJobId; stage?: number; scope: readonly string[] }) {
  return JSON.stringify([input.role, input.job ?? null, input.stage ?? null, [...input.scope].sort()]);
}

export async function loadRecordingSuite(dir: string): Promise<LoadedRecordingSuite> {
  const manifest = suiteManifestSchema.parse(JSON.parse(await readFile(join(dir, 'suite.json'), 'utf8')));
  const stepsDir = join(dir, 'steps');
  const names = (await readdir(stepsDir)).filter(name => name.endsWith('.json')).sort();
  const steps: RecordedStep[] = [];
  const byHash = new Map<string, RecordedStep>();
  const bySemantic = new Map<string, RecordedStep[]>();
  for (const name of names) {
    const step = recordedStepSchema.parse(JSON.parse(await readFile(join(stepsDir, name), 'utf8')));
    if (byHash.has(step.match.promptHash)) {
      throw new Error(`Duplicate recorded promptHash in ${manifest.name}: ${step.id}`);
    }
    byHash.set(step.match.promptHash, step);
    const key = semanticKey(step.match);
    const queue = bySemantic.get(key) ?? [];
    queue.push(step);
    bySemantic.set(key, queue);
    steps.push(step);
  }
  const semanticCursor = new Map<string, number>();

  function select(promptHash: string, work: Assignment): RecordedStep {
    if (manifest.matching === 'promptHash') {
      const exact = byHash.get(promptHash);
      if (!exact) throw new Error(`Missing recorded step for promptHash ${promptHash} in suite ${manifest.name}`);
      return exact;
    }
    const exact = byHash.get(promptHash);
    if (exact) return exact;
    const key = semanticKey({ role: work.role, job: work.job, stage: work.stage, scope: work.scope });
    const queue = bySemantic.get(key);
    const index = semanticCursor.get(key) ?? 0;
    const next = queue?.[index];
    if (!next) throw new Error(`Missing semantic recorded step ${key} (#${index + 1}) in suite ${manifest.name}`);
    semanticCursor.set(key, index + 1);
    return next;
  }

  return {
    manifest,
    steps,
    byHash,
    dispatch(spec) {
      return async (work, env, accounting) => {
        const request = materialize(spec, work);
        const step = select(request.promptHash, work);
        const id = accounting.start(request.prefixHash, `${manifest.name}:recorded`, request.promptHash, {
          backend: 'replay',
          job: request.job,
          jobId: request.jobId,
          toolsHash: sha256(JSON.stringify(request.grants)),
          environmentHash: sha256(manifest.name),
          retry: 'initial',
        });
        try {
          const parsed = request.parse(step.result);
          await env.validateResponse?.(parsed);
          const replaySpec = spec.agents.replayDir ? spec : { ...spec, agents: { ...spec.agents, replayDir: dir } };
          await applyReplay(env, replaySpec, work.scope, step.files);
          accounting.finish(id, simulated(step.usage));
          return parsed;
        } catch (error) {
          accounting.finish(id, simulated(step.usage), error instanceof Error ? error.message : String(error));
          throw error;
        }
      };
    },
  };
}

export async function writeRecordingSuite(dir: string, manifest: z.input<typeof suiteManifestSchema>, steps: readonly RecordedStep[]) {
  const validManifest = suiteManifestSchema.parse(manifest);
  const stepsDir = join(dir, 'steps');
  await mkdir(stepsDir, { recursive: true });
  await writeFile(join(dir, 'suite.json'), `${JSON.stringify(validManifest, null, 2)}\n`);
  for (const [index, step] of steps.entries()) {
    const validStep = recordedStepSchema.parse(step);
    const prefix = String(index + 1).padStart(3, '0');
    const slug = `${validStep.match.role}-${validStep.match.job ?? 'default'}`
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-');
    await writeFile(join(stepsDir, `${prefix}-${slug}.json`), `${JSON.stringify(validStep, null, 2)}\n`);
  }
}
