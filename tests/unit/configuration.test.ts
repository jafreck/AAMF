import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { changeMatrix, planProfile, schema } from '../../src/spec.ts';

const commands = {
  build: 'build', test: 'test', lint: 'lint', format: 'format',
  unitBuild: 'compile', unitTest: 'check', unitBoundaryCheck: 'abi', testRunner: 'node', unitTestRunner: 'jest',
};
const model = { model: 'example', effort: 'high', context: 'long_context' };
const route = { ...model, tier: 'fast' };
const deepseek = {
  auth: 'account', provider: 'deepseek-account', profile: 'headless', permissionMode: 'danger-full-access',
  home: '~/.dsh', extraArgs: ['--verbose'],
};
const deepseekConfig = {
  projectName: 'deepseek', source: { path: 'source', language: 'typescript' },
  target: { outputPath: 'target', language: 'javascript' },
  agents: { runtime: 'deepseek', deepseek },
};
const antigravity = {
  outputFormat: 'stream-json', mode: 'auto', sandbox: false,
  dangerouslySkipPermissions: true, disableSlashCommands: true, noServer: true,
  printTimeout: '10m', extraArgs: ['--log-file', 'agy.log'],
};
const antigravityConfig = {
  projectName: 'antigravity', source: { path: 'source', language: 'typescript' },
  target: { outputPath: 'target', language: 'javascript' },
  agents: { runtime: 'antigravity', antigravity },
};
const config = {
  version: 2, projectName: 'addition', guidance: ['Use pure functions'],
  requirements: [{ id: 'bounded-memory', description: 'Bounded memory use', scope: 'workspace' }],
  source: {
    path: 'source', language: 'typescript', languages: ['typescript', 'javascript'], branch: 'release',
    include: ['lib/**'], exclude: ['**/generated/**'], entryPoints: ['lib/index.ts'],
    buildProfiles: [{ name: 'base', defines: ['CHECKS'], platform: 'darwin', notes: 'Host build' }],
    indexers: { typescript: {
      command: 'scip-ts', args: ['index', '--output', '{output}'], cwd: '.', timeoutMs: 600_000, env: { INDEX_MODE: 'strict' },
    } },
    assets: [{ path: 'terms.txt', targetPath: 'LICENSE', kind: 'text', role: 'deliverable', notes: 'Keep license' }],
  },
  target: {
    outputPath: 'target', language: 'javascript', commands,
    git: { authorName: 'Tester', authorEmail: 'test@example.org', autoInit: false },
  },
  policy: {
    apiCompatibility: 'strict',
    prohibitedDependencies: ['left-pad'], allowedDependencies: ['zod'], allowExternalDependencies: false,
    strictDeadCodeLint: false,
    waivers: [{ id: 'empty', scope: 'unit-test', reason: 'Constants only', approvedBy: 'owner' }],
  },
  verification: {
    maxTaskRetries: 1, maxUnitRetries: 4, maxAuditRounds: 5,
    maxFinalRetries: 6, maxConvergenceRounds: 10, stage4ParallelWidth: 2, maxParallelRepairs: 2, maxApiEvolutionsPerUnit: 0,
    maxReplansPerUnit: 2, maxGlobalReplans: 8, canaryFanOutThreshold: 4, canaryCount: 2,
    offlineVerify: true, commandTimeoutMs: 1000,
  },
  oracle: {
    captureCommand: 'capture', verifyCommand: 'compare', differentialCommand: 'diff',
    timeoutMs: 2000,
    network: 'unix-socket', assetsPath: 'oracle-assets',
    loopbackListeners: [{ name: 'worker-rpc', host: '127.0.0.1' }],
  },
  agents: {
    runtime: 'copilot', cliCommand: 'provider', concurrency: 2, timeoutMs: 3000, inactivityTimeoutMs: 500,
    progressTimeoutMs: 1000, transportRetries: 2, schemaRetries: 3, tiers: { fast: model }, byRole: { resolver: route },
    retryEscalation: { ...route, onAttempt: 2 }, tokenBudget: 10000,
    costOverrides: { example: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 } },
  },
  pipeline: {
    stateDir: 'state', confinement: { enabled: true }, maxLinesPerTask: 200,
    coalesceSmallTasks: false,
  },
  languages: {
    custom: {
      aliases: ['customlang'], sourceExtension: 'xyz', sourceExtensions: ['xy'], defaultCommands: { ...commands },
      unitRootBarrels: ['lib'], moduleEntryNames: ['index.js'], gitignore: ['build/'],
      testPatterns: ['**/*.test.js'], manifest: 'npm',
      lockfiles: ['package-lock.json'], cacheEnv: { TOOL_CACHE: 'cache' }, cacheSeed: ['cache/seed'],
    },
  },
};

function locate(input: unknown, option: string) {
  let value = input;
  const path: string[] = [];
  const segments = option.split('.');
  for (const segment of segments) {
    const container = value as Record<string, unknown>;
    const key = segment === '*' ? Object.keys(container)[0] : segment;
    if (!Object.hasOwn(container, key)) throw new Error(`Missing fixture for ${option}`);
    path.push(key);
    value = container[key];
    if (path.length === segments.length) return { value, container, key, path };
  }
  throw new Error('Empty option name');
}

for (const option of Object.keys(changeMatrix)) {
  const input = option === 'agents.replayDir'
    ? { ...config, agents: { runtime: 'replay', replayDir: 'captures' } }
    : option.startsWith('agents.deepseek.')
      ? deepseekConfig
      : option.startsWith('agents.antigravity.')
        ? antigravityConfig
        : config;
  it(`accepts explicit ${option}`, () => {
    expect(locate(schema.parse(input), option).value).toEqual(locate(input, option).value);
  });

  it(`rejects malformed ${option}`, () => {
    const invalid = structuredClone(input);
    const { container, key, path } = locate(invalid, option);
    container[key] = { invalid: 1 };
    const result = schema.safeParse(invalid);
    expect(result.error?.issues.map(issue => issue.path.map(String))).toContainEqual(path);
  });
}

it('accepts the DeepSeek runtime and its supported model routes', () => {
  const parsed = schema.parse({
    projectName: 'deepseek', source: { path: 'source', language: 'typescript' },
    target: { outputPath: 'target', language: 'javascript' },
    agents: {
      runtime: 'deepseek',
      tiers: { balanced: { model: 'deepseek-flash', effort: 'high' } },
      byRole: { planner: { model: 'deepseek-v4-pro' } },
    },
  });
  expect(parsed.agents.runtime).toBe('deepseek');
  for (const effort of ['low', 'high', 'max'] as const) {
    expect(schema.safeParse({
      ...parsed, agents: { runtime: 'deepseek', tiers: { balanced: { model: 'deepseek-flash', effort } } },
    }).success).toBe(true);
  }
});

it('rejects DeepSeek routes with unsupported context or effort', () => {
  const base = {
    projectName: 'deepseek', source: { path: 'source', language: 'typescript' },
    target: { outputPath: 'target', language: 'javascript' },
  };
  for (const route of [
    { model: 'deepseek-flash', context: 'long_context' as const },
    { model: 'deepseek-flash', effort: 'medium' as const },
  ]) {
    const result = schema.safeParse({ ...base, agents: { runtime: 'deepseek', tiers: { balanced: route } } });
    expect(result.success).toBe(false);
  }
});

it('accepts the Antigravity runtime and validates supported effort, context, and progress timeout', () => {
  const base = {
    projectName: 'antigravity', source: { path: 'source', language: 'typescript' },
    target: { outputPath: 'target', language: 'javascript' },
  };
  const parsed = schema.parse({
    ...base,
    agents: {
      runtime: 'antigravity',
      progressTimeoutMs: 60_000,
      tiers: { balanced: { model: 'gemini-helium-high', effort: 'high' } },
    },
  });
  expect(parsed.agents.runtime).toBe('antigravity');
  for (const effort of ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
    expect(schema.safeParse({
      ...base, agents: { runtime: 'antigravity', tiers: { balanced: { model: 'gemini-helium-high', effort } } },
    }).success).toBe(true);
  }
  for (const invalid of [
    { runtime: 'antigravity', tiers: { balanced: { model: 'gemini-helium-high', context: 'long_context' as const } } },
    { runtime: 'antigravity', tiers: { balanced: { model: 'gemini-helium-high', effort: 'minimal' as const } } },
    { runtime: 'antigravity', progressTimeoutMs: 60_000, antigravity: { outputFormat: 'json' as const } },
    { runtime: 'copilot', antigravity: { noServer: true } },
  ]) {
    expect(schema.safeParse({ ...base, agents: invalid }).success).toBe(false);
  }
});

it('parses the Celeborn Worker migration config with Antigravity Gemini Helium High', () => {
  const file = join(import.meta.dirname, '../../examples/celeborn-worker/migration.config.json');
  const parsed = schema.parse(JSON.parse(readFileSync(file, 'utf8')));
  expect(parsed.agents.runtime).toBe('antigravity');
  expect(parsed.agents.tiers).toEqual({
    fast: { model: 'gemini-helium-high', effort: 'high' },
    balanced: { model: 'gemini-helium-high', effort: 'high' },
    frontier: { model: 'gemini-helium-high', effort: 'high' },
  });
  expect(parsed.source.indexers.scala.timeoutMs).toBe(1_800_000);
  expect(parsed.source.indexers.java.timeoutMs).toBe(1_800_000);
  expect(parsed.verification.offlineVerify).toBe(false);
  expect(parsed.verification.maxApiEvolutionsPerUnit).toBe(10);
  expect(parsed.requirements.filter(r => r.scope === 'workspace').map(r => r.id)).toEqual(['durability', 'performance']);
  expect(parsed.requirements.filter(r => r.scope !== 'workspace').map(r => r.id))
    .toEqual(['rust-native-architecture', 'safe-rust', 'settings-validation']);
});

it('does not bind mutable requirements or guidance into the plan identity', () => {
  const original = schema.parse(config);
  const changed = schema.parse({
    ...config,
    guidance: [...config.guidance, 'Use a different approach'],
    requirements: [{ id: 'latency', description: 'Keep latency bounded' }],
  });
  expect(planProfile(changed)).toBe(planProfile(original));
});

it('rejects duplicate requirement ids and removed planning fields', () => {
  expect(schema.safeParse({
    ...config,
    requirements: [{ id: 'same', description: 'first' }, { id: 'same', description: 'second' }],
  }).success).toBe(false);
  for (const invalid of [
    { ...config, target: { ...config.target, framework: 'tokio' } },
    { ...config, policy: { ...config.policy, style: 'native-rewrite' } },
    { ...config, policy: { ...config.policy, charter: 'Keep the architecture' } },
    { ...config, policy: { ...config.policy, nonFunctionalRequirements: ['Bounded memory'] } },
    { ...config, verification: { ...config.verification, auditMode: 'every-task' } },
    { ...config, verification: { ...config.verification, sampleRate: 0.5 } },
    { ...config, languages: { custom: { ...config.languages.custom, promptHints: ['Use exports'] } } },
  ]) expect(schema.safeParse(invalid).success).toBe(false);
});
