import { describe, expect, it } from 'vitest';
import { ConfigurationError } from '../../../src/config.ts';
import { formatConfigErrorHuman, formatSnapshotHuman } from '../../../src/observability/cli-format.ts';
import { emptySnapshot } from '../../../src/observability/projection.ts';

describe('formatConfigErrorHuman', () => {
  it('formats multiple issues with nested paths and empty root paths as a readable list', () => {
    const error = new ConfigurationError([
      { path: [], message: 'Unrecognized key: "policy"' },
      { path: ['checks', 'lint'], message: 'checks.lint cannot be "hard" when target.commands.lint is false' },
      { path: ['target', 'oracle', 'services', 0, 'name'], message: 'Invalid input' },
    ]);

    expect(formatConfigErrorHuman(error)).toBe([
      '✗ Invalid configuration:',
      '  - (root): Unrecognized key: "policy"',
      '  - checks.lint: checks.lint cannot be "hard" when target.commands.lint is false',
      '  - target.oracle.services.0.name: Invalid input',
    ].join('\n'));
  });

  it('includes self-contained oracle stage summary in formatSnapshotHuman when active', () => {
    const base = emptySnapshot('ready');
    const formatted = formatSnapshotHuman({
      ...base,
      run: {
        id: 'run-1',
        name: 'demo',
        status: 'running',
        headCommit: 'a'.repeat(40),
        oracleHeadCommit: 'b'.repeat(40),
        oracleDigest: '1234567890abcdef',
        sourceFingerprint: 'fp-1',
        architecture: 'arch',
        skippedSources: [],
        error: null,
        createdAt: 1,
        updatedAt: 2,
      },
      oracle: {
        ...base.oracle,
        active: true,
        status: 'done',
        action: 'reused',
        digest: '1234567890abcdef',
        suiteTotal: 3,
        suiteDone: 3,
        traceability: {
          mappedCommunities: 2,
          totalCommunities: 3,
          mappedEntryPoints: 1,
          totalEntryPoints: 1,
          unmappedCommunities: ['c3'],
        },
      },
    });
    expect(formatted).toContain('Oracle:       done (reused) · 1234567890 · 3/3 suites · 2/3 communities');
  });
});
