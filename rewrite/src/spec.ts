import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { id, role, path } from './contracts.ts';

const positive = z.int().positive();
const retries = z.int().nonnegative();
const text = z.string().min(1);
const strings = z.array(text).default([]);
const commands = z.strictObject({
  build: text.optional(), test: text.optional(), lint: text.optional(), format: text.optional(),
  unitBuild: text.optional(), unitTest: text.optional(), unitBoundaryCheck: text.optional(),
  testRunner: text.optional(), unitTestRunner: text.optional(),
});
const model = z.strictObject({ model: text, effort: text.optional() });
const tier = z.enum(['fast', 'balanced', 'frontier']);
export const schema = z.strictObject({
  projectName: text, guidance: strings,
  source: z.strictObject({
    path: text, language: text, languages: strings, branch: text.optional(), include: strings, exclude: strings,
    entryPoints: z.array(path).default([]),
    buildProfiles: z.array(z.strictObject({ name: id, defines: strings, platform: text.optional() })).default([]),
    assets: z.array(z.strictObject({ path, targetPath: path.optional(), kind: text, role: text.optional() })).default([]),
  }),
  target: z.strictObject({
    outputPath: text, language: text, framework: text.optional(), commands: commands.prefault({}),
    git: z.strictObject({
      authorName: text.default('AAMF'), authorEmail: text.default('aamf@local.invalid'), autoInit: z.boolean().default(true),
    }).prefault({}),
  }),
  policy: z.strictObject({
    style: text.default('native-rewrite'), ffi: text.default('forbid'), apiCompatibility: text.default('idiomatic'),
    prohibitedDependencies: strings, allowedDependencies: strings, allowExternalDependencies: z.boolean().default(true),
    nonFunctionalRequirements: strings, strictDeadCodeLint: z.boolean().default(true),
    waivers: z.array(z.strictObject({ id, scope: text, reason: text, approvedBy: text })).default([]),
  }).prefault({}),
  verification: z.strictObject({
    auditMode: z.enum(['risk-gated', 'every-task']).default('every-task'), sampleRate: z.number().min(0).max(1).default(1),
    maxTaskRetries: retries.default(3), maxUnitRetries: retries.default(2), maxAuditRounds: positive.default(2),
    maxFinalRetries: retries.default(3), maxConvergenceRounds: positive.default(15), stage4ParallelWidth: positive.default(3),
    maxApiEvolutionsPerUnit: retries.default(1), offlineVerify: z.boolean().default(false), commandTimeoutMs: positive.default(300000),
  }).prefault({}),
  oracle: z.strictObject({
    captureCommand: text, verifyCommand: text, differentialCommand: text.optional(), policyCommand: text.optional(),
    mutationCommand: text.optional(), unitCommand: text.optional(), sliceCommands: z.record(id, text).optional(),
    timeoutMs: positive.optional(),
  }).optional(),
  agents: z.strictObject({
    runtime: z.enum(['copilot', 'claude-code', 'replay']).default('copilot'), cliCommand: text.optional(),
    replayDir: text.optional(), concurrency: positive.default(4), timeoutMs: positive.default(600000),
    tiers: z.partialRecord(tier, model).default({}),
    byRole: z.partialRecord(role, z.strictObject({ tier, effort: text.optional() })).default({}),
    retryEscalation: z.strictObject({ tier, onAttempt: positive }).optional(), tokenBudget: positive.optional(),
    costOverrides: z.record(text, z.strictObject({ input: z.number().nonnegative(), output: z.number().nonnegative() })).optional(),
  }).prefault({}),
  pipeline: z.strictObject({
    stateDir: text.default('.aamf'), confinement: z.strictObject({ enabled: z.boolean().default(true) }).prefault({}),
    maxLinesPerTask: positive.default(1500), assignedSourceInlineBytes: positive.default(12288),
    assignedSourceChunkLines: positive.default(300),
  }).prefault({}),
  languages: z.record(text, z.strictObject({
    aliases: strings, sourceExtension: text, sourceExtensions: strings, defaultCommands: commands.prefault({}), promptHints: strings,
  })).default({}),
});
export type Spec = z.infer<typeof schema>;

export function immutable<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) immutable(entry);
    Object.freeze(value);
  }
  return value;
}

export function load(file: string): Spec {
  const spec = schema.parse(JSON.parse(readFileSync(file, 'utf8')));
  const root = dirname(resolve(file));
  spec.source.path = resolve(root, spec.source.path);
  spec.target.outputPath = resolve(root, spec.target.outputPath);
  spec.pipeline.stateDir = resolve(root, spec.pipeline.stateDir);
  if (spec.agents.replayDir) spec.agents.replayDir = resolve(root, spec.agents.replayDir);
  return immutable(spec);
}
