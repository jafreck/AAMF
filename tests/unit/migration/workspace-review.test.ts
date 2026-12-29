import { describe, expect, it } from 'vitest';
import type { CheckResult, Plan } from '../../../src/contracts.ts';
import {
  buildWorkspaceFixContext,
  excerptText,
  formatWorkspaceDiffSummary,
  prepareWorkspaceIntegrationBrief,
  summarizeWorkspaceChecks,
} from '../../../src/migration/workspace-review.ts';
import { makeSource, makeSpec } from '../../shared/fixtures.ts';

describe('workspace integration review brief', () => {
  it('summarizes oracle statuses across not-configured, skipped, failed, and head+tail excerpts without duplicating oracle output', () => {
    const noOracleSpec = makeSpec('/tmp/ws-review-no-oracle');
    const noOracle = summarizeWorkspaceChecks(noOracleSpec, [
      { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'build banner' },
      { name: 'test', passed: true, severity: 'hard', exitCode: 0, durationMs: 10, output: '18 passed (18)' },
    ]);
    expect(noOracle.oracleCoverage).toEqual({ configured: false, status: 'not-configured' });
    expect(noOracle.checks).toEqual([
      { name: 'build', passed: true, severity: 'hard', exitCode: 0 },
      { name: 'test', passed: true, severity: 'hard', exitCode: 0, outputExcerpt: '18 passed (18)' },
    ]);

    const withOracleSpec = makeSpec('/tmp/ws-review-oracle', {
      target: { path: '/tmp/ws-review-oracle/out', language: 'javascript', oracle: { command: 'node oracle.mjs' } },
    });
    const skipped = summarizeWorkspaceChecks(withOracleSpec, [
      { name: 'oracle', passed: true, severity: 'hard', exitCode: null, durationMs: 1, output: '', skipped: true },
    ]);
    expect(skipped.oracleCoverage).toEqual({ configured: true, status: 'skipped', exitCode: null, durationMs: 1 });

    const failedChecks: CheckResult[] = [
      {
        name: 'oracle',
        passed: false,
        severity: 'hard',
        exitCode: 1,
        durationMs: 25,
        output: `START ${'x'.repeat(2_000)} END_FAILURE_SUMMARY`,
      },
      {
        name: 'lint',
        passed: false,
        severity: 'advisory',
        exitCode: 1,
        durationMs: 4,
        output: 'warning: unused export',
      },
    ];
    const failed = summarizeWorkspaceChecks(withOracleSpec, failedChecks);
    expect(failed.oracleCoverage.status).toBe('failed');
    expect(failed.oracleCoverage.outputExcerpt).toContain('START');
    expect(failed.oracleCoverage.outputExcerpt).toContain('END_FAILURE_SUMMARY');
    expect(failed.checks.find(c => c.name === 'oracle')?.outputExcerpt).toBeUndefined();
    expect(failed.checks.find(c => c.name === 'lint')?.outputExcerpt).toBe('warning: unused export');

    const excerpt = excerptText(`HEAD-${'M'.repeat(200)}-TAIL`, 60);
    expect(excerpt).toContain('HEAD-');
    expect(excerpt).toContain('-TAIL');
    expect(excerpt).toContain('[truncated]');
  });

  it('scopes fix context for unit paths, falls back to workspace catalog for root files, and formats truncated multi-unit diffs', async () => {
    const spec = makeSpec('/tmp/ws-review-brief', {
      source: { path: '/tmp/ws-review-brief/src', languages: ['typescript'], entryPoints: ['app/main.ts'] },
    });
    const source = makeSource(
      '/tmp/ws-review-brief',
      {
        'core/a.ts': 'export const a = 1;\n',
        'mid/b.ts': 'export const b = 2;\n',
        'app/main.ts': 'export const m = 3;\n',
        'isolated/z.ts': 'export const z = 4;\n',
      },
      {
        edges: [
          { from: 'mid/b.ts', to: 'core/a.ts', kind: 'call', name: 'a', line: 1 },
          { from: 'app/main.ts', to: 'core/a.ts', kind: 'call', name: 'a', line: 1 },
          { from: 'core/a.ts', to: 'app/main.ts', kind: 'call', name: 'm', line: 1 },
        ],
      },
    );
    const plan: Plan = {
      architecture: 'Layered workspace',
      units: [
        { id: 'core', root: 'src/core', contract: 'Core', dependsOn: [], tasks: [], sources: ['core/a.ts'], sourceLines: 1, planState: 'planned' },
        { id: 'mid', root: 'src/mid', contract: 'Mid', dependsOn: ['core'], tasks: [], sources: ['mid/b.ts'], sourceLines: 1, planState: 'planned' },
        { id: 'app', root: 'src/app', contract: 'App', dependsOn: ['mid'], tasks: [], sources: ['app/main.ts'], sourceLines: 1, planState: 'planned' },
        { id: 'isolated', root: 'src/isolated', contract: 'Isolated', dependsOn: [], tasks: [], sources: ['isolated/z.ts'], sourceLines: 1, planState: 'planned' },
      ],
      skippedSources: [],
      skippedSymbols: [],
      dependencyBreaks: [{ fromUnit: 'core', toUnit: 'app', reason: 'Callback inversion' }],
    };

    const brief = await prepareWorkspaceIntegrationBrief(spec, source, plan);
    expect(brief.selectedSeams.map(s => `${s.fromUnit}->${s.toUnit}:${s.relation}`)).toEqual([
      'app->core:transitive-dep',
      'mid->core:direct-dep',
    ]);

    const unitScopedFix = buildWorkspaceFixContext(brief, ['src/mid/b.js']);
    const parsedUnitFix = JSON.parse(unitScopedFix.sourceContext!) as { unitContracts: Array<{ id: string }> };
    expect(parsedUnitFix.unitContracts.map(u => u.id)).toEqual(['app', 'core', 'mid']);

    const rootFileFix = buildWorkspaceFixContext(brief, ['Cargo.toml']);
    const parsedRootFix = JSON.parse(rootFileFix.sourceContext!) as { unitContracts: Array<{ id: string }> };
    expect(parsedRootFix.unitContracts.map(u => u.id)).toEqual(['app', 'core', 'isolated', 'mid']);
    expect(rootFileFix.details?.dependencyBreaks).toHaveLength(1);

    const summary = formatWorkspaceDiffSummary(
      [
        'src/core/a.js',
        'src/mid/b.js',
        'src/app/m.js',
        'src/isolated/z.js',
        'nested/deep/file.js',
        'Cargo.toml',
      ],
      plan,
      50,
      2,
    );
    expect(summary).toContain('Changed files by unit (4 units; showing top 2): app: 1 file(s), core: 1 file(s)');
    expect(summary).toContain('Workspace-root/shared changed files (2 total):\nCargo.toml\nnested/deep/file.js');
  });
});
