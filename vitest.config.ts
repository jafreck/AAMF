import { globSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { defineConfig } from 'vitest/config';

const native = [
  'tests/agents/{backends-and-launcher,provider-usage,timeouts-and-422}.test.ts',
  'tests/analysis/{source-index,target-index}.test.ts',
  'tests/languages/{language-packs,scaffold-toolchains}.test.ts',
  'tests/observability/{recorded-projections,revision-invalidation,visualizer,visualizer-browser}.test.ts',
  'tests/pipeline/chaos-pipeline.test.ts',
  'tests/pipeline/runtime/{checkpoint-adapter,end-to-end-flow,lifecycle-and-error-policy,native-adopt-and-retry,preflight,runtime-failures,stage3-wip-resume,state-recovery}.test.ts',
  'tests/pipeline/stages/{chaos-pipeline-stage4,stage3-audit-remediation}.test.ts',
  'tests/scripts/generate-demo.test.ts',
  'tests/spec/showcase-fixtures.test.ts',
  'tests/util/process-util.test.ts',
  'tests/verification/resolved-dependencies.test.ts',
  'tests/workspace/{candidate,chaos-acceptance,confinement-matrix,git-repo,git-workspace-conformance,merge-queue,run-ledger,run-lock,sandbox,state-recovery,telemetry-fencing}.test.ts',
];
const contracts = [
  'tests/pipeline/runtime/contracts-and-wiring.test.ts',
  'tests/pipeline/stages/{stage4-audit-shards,stage5-confirmation-and-witnesses}.test.ts',
];
const components = [
  'tests/pipeline/**/*.test.ts',
  'tests/observability/{audit-projections,report,run-state-projector}.test.ts',
  'tests/verification/{shared-workspace-services,workspace-gates}.test.ts',
  'tests/workspace/{assets,lockfiles}.test.ts',
];
const lanes: Record<'fast' | 'component' | 'native' | 'quality' | 'agent-free', string[]> = {
  fast: [],
  component: [],
  native: [],
  quality: [],
  'agent-free': [],
};
for (const path of globSync('tests/**/*.test.ts', { cwd: import.meta.dirname })) {
  const file = path.replaceAll('\\', '/');
  if (matchesGlob(file, '**/agent-free-*.test.ts')) lanes['agent-free'].push(file);
  else if (matchesGlob(file, 'tests/{benchmarks,invariants}/**') || file === 'tests/pipeline/benchmarks-and-escape-rate.test.ts') lanes.quality.push(file);
  else if (native.some(pattern => matchesGlob(file, pattern))) lanes.native.push(file);
  else if (!contracts.some(pattern => matchesGlob(file, pattern)) && components.some(pattern => matchesGlob(file, pattern))) lanes.component.push(file);
  else lanes.fast.push(file);
}

export default defineConfig({
  test: {
    projects: Object.entries(lanes).map(([name, include]) => ({ extends: true, test: { name, include } })),
    setupFiles: ['tests/helpers/memory-pipeline-sqlite.ts', 'tests/helpers/source-policy-bootstrap.ts'],
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text-summary', 'json', 'lcov'],
      reportOnFailure: true,
      exclude: [],
      // Global and per-module coverage floors for AAMF.
      thresholds: {
        lines: 90,
        branches: 76,
        functions: 90,
        statements: 89,
        'src/index.ts': {
          lines: 95,
          branches: 80,
          functions: 85,
          statements: 94,
        },
        'src/spec/**/*.ts': {
          lines: 95,
          branches: 90,
          functions: 95,
          statements: 95,
        },
        'src/workspace/**/*.ts': {
          lines: 88,
          branches: 72,
          functions: 90,
          statements: 85,
        },
        'src/analysis/**/*.ts': {
          lines: 92,
          branches: 65,
          functions: 88,
          statements: 90,
        },
        'src/verification/**/*.ts': {
          lines: 94,
          branches: 80,
          functions: 94,
          statements: 90,
        },
        'src/agents/**/*.ts': {
          lines: 92,
          branches: 78,
          functions: 90,
          statements: 90,
        },
        'src/languages/**/*.ts': {
          lines: 85,
          branches: 70,
          functions: 90,
          statements: 83,
        },
        'src/observability/**/*.ts': {
          lines: 95,
          branches: 80,
          functions: 95,
          statements: 95,
        },
        'src/pipeline/**/*.ts': {
          lines: 88,
          branches: 68,
          functions: 82,
          statements: 86,
        },
        'src/policy/**/*.ts': {
          lines: 90,
          branches: 80,
          functions: 90,
          statements: 88,
        },
      },
    },
  },
});
