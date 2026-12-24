import { expect, it } from 'vitest';
import { changeMatrix, planProfile, schema } from '../src/spec.ts';

const commands = {
  build: 'build', test: 'test', lint: 'lint', format: 'format', dependencyGraph: 'dependencies',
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
const config = {
  version: 2, projectName: 'addition', guidance: ['Use pure functions'],
  requirements: [{ id: 'bounded-memory', description: 'Bounded memory use' }],
  source: {
    path: 'source', language: 'typescript', languages: ['typescript', 'javascript'], branch: 'release',
    include: ['lib/**'], exclude: ['**/generated/**'], entryPoints: ['lib/index.ts'],
    buildProfiles: [{ name: 'base', defines: ['CHECKS'], platform: 'darwin', notes: 'Host build' }],
    indexers: { typescript: {
      command: 'scip-ts', args: ['index', '--output', '{output}'], cwd: '.', env: { INDEX_MODE: 'strict' },
    } },
    assets: [{ path: 'terms.txt', targetPath: 'LICENSE', kind: 'text', role: 'deliverable', notes: 'Keep license' }],
  },
  target: {
    outputPath: 'target', language: 'javascript', commands,
    git: { authorName: 'Tester', authorEmail: 'test@example.org', autoInit: false },
  },
  policy: {
    ffi: 'allow-internal', apiCompatibility: 'strict',
    prohibitedDependencies: ['left-pad'], allowedDependencies: ['zod'], allowExternalDependencies: false,
    strictDeadCodeLint: false,
    waivers: [{ id: 'empty', scope: 'unit-test', reason: 'Constants only', approvedBy: 'owner' }],
  },
  verification: {
    assurance: 'certified',
    auditMode: 'every-task', sampleRate: 0.3, maxTaskRetries: 1, maxUnitRetries: 4, maxAuditRounds: 5,
    maxFinalRetries: 6, maxConvergenceRounds: 10, stage4ParallelWidth: 2, maxApiEvolutionsPerUnit: 0,
    maxReplansPerUnit: 2, maxGlobalReplans: 8, canaryFanOutThreshold: 4, canaryCount: 2,
    offlineVerify: true, commandTimeoutMs: 1000,
  },
  oracle: {
    captureCommand: 'capture', verifyCommand: 'compare', differentialCommand: 'diff',
    mutationCommand: 'mutate', timeoutMs: 2000,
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
    coalesceSmallTasks: false, wideUnit: { minParallelWidth: 4, minEstimatedLines: 800 },
  },
  languages: {
    custom: {
      aliases: ['customlang'], sourceExtension: 'xyz', sourceExtensions: ['xy'], defaultCommands: { ...commands },
      unitRootBarrels: ['lib'], moduleEntryNames: ['index.js'], gitignore: ['build/'],
      scaffoldFiles: { 'lib/index.js': 'export {};' }, testPatterns: ['**/*.test.js'], manifest: 'npm',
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
    { ...config, languages: { custom: { ...config.languages.custom, promptHints: ['Use exports'] } } },
  ]) expect(schema.safeParse(invalid).success).toBe(false);
});
