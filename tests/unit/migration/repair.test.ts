import { describe, expect, it } from 'vitest';
import type { Gate, Issue } from '../../../src/contracts.ts';
import { pathsOverlap } from '../../../src/migration/locks.ts';
import { classifyGates, partitionFindings } from '../../../src/migration/repair.ts';

function issue(
  id: string,
  paths: string[],
  extra: Partial<Omit<Issue, 'id' | 'paths'>> = {},
): Issue {
  return {
    id,
    message: `Issue ${id}`,
    paths,
    obligations: extra.obligations ?? [],
    ...extra,
  };
}

describe('partitionFindings', () => {
  it('returns an empty list for empty findings', () => {
    expect(partitionFindings([], 3)).toEqual([]);
  });

  it('groups findings sharing the same repairGroup into one cluster', () => {
    const clusters = partitionFindings([
      issue('f1', ['src/a/one.ts'], { repairGroup: 'error-mapping' }),
      issue('f2', ['src/b/two.ts'], { repairGroup: 'error-mapping' }),
      issue('f3', ['src/c/three.ts'], { repairGroup: 'framing' }),
    ], 3);

    expect(clusters).toHaveLength(2);
    const errorCluster = clusters.find(c => c.repairGroup === 'error-mapping');
    expect(errorCluster?.findings.map(f => f.id)).toEqual(['f1', 'f2']);
    expect(errorCluster?.paths).toEqual(['src/a/one.ts', 'src/b/two.ts']);
  });

  it('union-find merges clusters with overlapping file or directory paths', () => {
    const clusters = partitionFindings([
      issue('f1', ['src/core/a.ts']),
      issue('f2', ['src/core']),
      issue('f3', ['src/core/b.ts', 'src/util/x.ts']),
      issue('f4', ['src/other/z.ts']),
    ], 4);

    expect(clusters).toHaveLength(2);
    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        for (const a of clusters[i].paths) {
          for (const b of clusters[j].paths) {
            expect(pathsOverlap(a, b)).toBe(false);
          }
        }
      }
    }
    const merged = clusters.find(c => c.paths.includes('src/core'));
    expect(merged?.findings.map(f => f.id)).toEqual(['f1', 'f2', 'f3']);
  });

  it('caps clusters to maxAgents by merging same directory, then shared obligation, then fewest findings', () => {
    const clusters = partitionFindings([
      issue('f1', ['src/auth/login.ts'], { obligations: ['ob-auth'] }),
      issue('f2', ['src/auth/logout.ts'], { obligations: ['ob-session'] }),
      issue('f3', ['src/net/client.ts'], { obligations: ['ob-retry'] }),
      issue('f4', ['src/rpc/handler.ts'], { obligations: ['ob-retry'] }),
      issue('f5', ['src/cli/main.ts']),
    ], 3);

    expect(clusters).toHaveLength(3);
    const authCluster = clusters.find(c => c.paths.includes('src/auth/login.ts'));
    expect(authCluster?.paths).toEqual(['src/auth/login.ts', 'src/auth/logout.ts']);
    const retryCluster = clusters.find(c => c.paths.includes('src/net/client.ts'));
    expect(retryCluster?.paths).toEqual(['src/net/client.ts', 'src/rpc/handler.ts']);
    const cliCluster = clusters.find(c => c.paths.includes('src/cli/main.ts'));
    expect(cliCluster?.paths).toEqual(['src/cli/main.ts']);
  });

  it('balances unrelated clusters by merging those with fewest findings first', () => {
    const clusters = partitionFindings([
      issue('a1', ['dir-a/x.ts'], { repairGroup: 'big' }),
      issue('a2', ['dir-a/y.ts'], { repairGroup: 'big' }),
      issue('a3', ['dir-a/z.ts'], { repairGroup: 'big' }),
      issue('b1', ['dir-b/x.ts']),
      issue('c1', ['dir-c/x.ts']),
      issue('d1', ['dir-d/x.ts']),
    ], 3);

    expect(clusters).toHaveLength(3);
    const sizes = clusters.map(c => c.findings.length).sort((a, b) => a - b);
    expect(sizes).toEqual([1, 2, 3]);
  });
});

describe('classifyGates', () => {
  it('passes when all gates pass', () => {
    const gates: Gate[] = [
      { name: 'unit-build', passed: true, diagnostics: 'ok', durationMs: 10 },
      { name: 'unit-test', passed: true, diagnostics: 'ok', durationMs: 20 },
    ];
    const result = classifyGates(gates, 'unit', 3);
    expect(result.passed).toBe(true);
    expect(result.hard).toHaveLength(0);
    expect(result.advisory).toHaveLength(0);
    expect(result.hardFindings).toHaveLength(0);
    expect(result.advisoryFindings).toHaveLength(0);
  });

  it('treats explicit advisory gates and minor/deferred-only findings as non-blocking', () => {
    const gates: Gate[] = [
      { name: 'unit-build', passed: true, diagnostics: 'ok', durationMs: 10 },
      {
        name: 'unit-lint',
        passed: false,
        diagnostics: 'unused pub fn',
        durationMs: 5,
        findings: [issue('dead-code', ['src/lib.ts'], { severity: 'minor', deferredToStage: 4 })],
      },
      {
        name: 'style-check',
        passed: false,
        severity: 'advisory',
        diagnostics: 'minor style notice',
        durationMs: 3,
      },
    ];
    const result = classifyGates(gates, 'unit', 3, { fallbackPaths: ['src'] });
    expect(result.passed).toBe(true);
    expect(result.hard).toHaveLength(0);
    expect(result.advisory).toHaveLength(2);
    expect(result.advisoryFindings).toHaveLength(2);
    expect(result.advisoryFindings[0].deferredToStage).toBe(4);
  });

  it('treats build, test, and blocking failures as hard and synthesizes fallback findings when unstructured', () => {
    const gates: Gate[] = [
      { name: 'unit-build', passed: false, diagnostics: 'linker failure', durationMs: 15, exitCode: 1 },
      { name: 'unit-lint', passed: false, severity: 'advisory', diagnostics: 'warning', durationMs: 5 },
    ];
    const result = classifyGates(gates, 'unit', 3, { fallbackPaths: ['crates/core'], fallbackId: 'core-build' });
    expect(result.passed).toBe(false);
    expect(result.hard.map(g => g.name)).toEqual(['unit-build']);
    expect(result.advisory.map(g => g.name)).toEqual(['unit-lint']);
    expect(result.hardFindings).toHaveLength(1);
    expect(result.hardFindings[0].paths).toEqual(['crates/core']);
  });
});
