import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import type { CommunityGraphResult } from '../../../src/contracts.ts';
import {
  computeCommunityTraceability,
  computeOracleDigest,
  inspectOracleStatus,
  OracleMetadataError,
  readOracleMetadata,
  resolveRuntimeOracle,
  targetContractGuidance,
  writeOracleMetadata,
  type OracleMetadata,
} from '../../../src/oracle/index.ts';
import { preservesPosixMode } from '../../../src/platform.ts';

function makeMetadata(overrides: Partial<OracleMetadata> = {}): OracleMetadata {
  return {
    schemaVersion: 1,
    command: 'node $RAA_ORACLE_DIR/runner.mjs',
    network: 'none',
    confinement: 'confined',
    targetContract: {
      summary: 'CLI calculator supporting add and mul commands',
      entrypoint: 'dist/cli.js',
      boundary: 'cli',
      invariants: ['Exit code 0 on valid input', 'Deterministic JSON output'],
      outOfScope: ['Interactive REPL'],
    },
    suites: [
      {
        id: 'smoke',
        root: 'suites/smoke',
        description: 'Basic add/mul smoke checks',
        sources: ['src/cli.ts', 'src/math.ts'],
        communities: ['c-cli'],
      },
      {
        id: 'edge-cases',
        root: 'suites/edge-cases',
        description: 'Overflow and invalid flag handling',
        sources: ['src/math.ts'],
        communities: ['c-math'],
      },
    ],
    ...overrides,
  };
}

describe('oracle metadata contract and digest', () => {
  it('validates oracle.json metadata and rejects duplicate suites or invalid service confinement', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'raa-oracle-meta-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));

    const meta = makeMetadata();
    await writeOracleMetadata(dir, meta);
    const loaded = await readOracleMetadata(dir);
    expect(loaded).toEqual(meta);

    await writeFile(join(dir, 'oracle.json'), JSON.stringify({
      ...meta,
      suites: [meta.suites[0], meta.suites[0]],
    }), 'utf8');
    await expect(readOracleMetadata(dir)).rejects.toThrow(OracleMetadataError);

    await writeFile(join(dir, 'oracle.json'), JSON.stringify({
      ...meta,
      network: 'none',
      confinement: 'confined',
      services: [{ name: 'db', command: 'node svc.mjs' }],
    }), 'utf8');
    await expect(readOracleMetadata(dir)).rejects.toThrow(OracleMetadataError);
  });

  it('computes deterministic oracle digest excluding provenance and .git, tracking exec bits, and rejecting symlinks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'raa-oracle-digest-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));

    await mkdir(join(dir, '.git'), { recursive: true });
    await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    await writeFile(join(dir, 'runner.mjs'), 'console.log("ok");\n', 'utf8');
    const meta = makeMetadata();
    await writeOracleMetadata(dir, meta);

    const first = await computeOracleDigest(dir);

    await writeOracleMetadata(dir, {
      ...meta,
      provenance: {
        sourceFingerprint: 'fp-1',
        oracleDigest: first,
        certifiedAt: '2026-01-01T00:00:00.000Z',
        status: 'certified',
        negativeControlExitCode: 1,
        traceability: {
          mappedCommunities: 2,
          totalCommunities: 2,
          mappedEntryPoints: 1,
          totalEntryPoints: 1,
          unmappedCommunities: [],
        },
      },
    });
    const afterProvenance = await computeOracleDigest(dir);
    expect(afterProvenance).toBe(first);

    await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/other\n', 'utf8');
    expect(await computeOracleDigest(dir)).toBe(first);

    if (preservesPosixMode()) {
      await chmod(join(dir, 'runner.mjs'), 0o755);
      const afterExec = await computeOracleDigest(dir);
      expect(afterExec).not.toBe(first);
      await chmod(join(dir, 'runner.mjs'), 0o644);
      expect(await computeOracleDigest(dir)).toBe(first);
    }

    await writeFile(join(dir, 'runner.mjs'), 'console.log("changed");\n', 'utf8');
    expect(await computeOracleDigest(dir)).not.toBe(first);

    await symlink(join(dir, 'runner.mjs'), join(dir, 'link.mjs'));
    await expect(computeOracleDigest(dir)).rejects.toThrow(OracleMetadataError);
  });

  it('computes Lore community and entry point traceability and formats targetContract guidance', () => {
    const graph: CommunityGraphResult = {
      parentId: null,
      level: 0,
      scope: [],
      nodes: [
        { id: 'c-cli', parentId: null, label: 'cli', kind: 'community', level: 0, fileCount: 1, symbolCount: 3, totalLines: 50, hubSymbols: [], sampleFiles: ['src/cli.ts'], canDrillDown: false },
        { id: 'c-math', parentId: null, label: 'math', kind: 'community', level: 0, fileCount: 1, symbolCount: 4, totalLines: 80, hubSymbols: [], sampleFiles: ['src/math.ts'], canDrillDown: false },
        { id: 'c-unused', parentId: null, label: 'unused', kind: 'community', level: 0, fileCount: 1, symbolCount: 1, totalLines: 10, hubSymbols: [], sampleFiles: ['src/unused.ts'], canDrillDown: false },
      ],
      edges: [],
      totals: { nodes: 3, edges: 0, files: 3, symbols: 8, lines: 140 },
      truncatedNodes: false,
      truncatedEdges: false,
    };
    const meta = makeMetadata();
    const trace = computeCommunityTraceability(graph, meta.suites, ['src/cli.ts', 'src/missing.ts']);
    expect(trace).toEqual({
      mappedCommunities: 2,
      totalCommunities: 3,
      mappedEntryPoints: 1,
      totalEntryPoints: 2,
      unmappedCommunities: ['c-unused'],
    });

    const guidance = targetContractGuidance(meta);
    expect(guidance).toEqual([
      'Oracle target contract (cli): CLI calculator supporting add and mul commands',
      'Oracle target entrypoint: dist/cli.js',
      'Oracle invariant: Exit code 0 on valid input',
      'Oracle invariant: Deterministic JSON output',
      'Oracle out of scope: Interactive REPL',
      'Oracle suites: smoke (Basic add/mul smoke checks); edge-cases (Overflow and invalid flag handling)',
    ]);
  });

  it('resolves runtime oracle configuration and inspects freshness transitions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-oracle-status-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const oracleDir = join(root, 'oracle');
    await mkdir(oracleDir, { recursive: true });
    const spec = parseConfig({
      name: 'demo',
      stateDir: join(root, 'state'),
      source: { path: join(root, 'src'), languages: ['typescript'], entryPoints: ['src/cli.ts'] },
      target: {
        path: join(root, 'out'),
        language: 'rust',
        oracle: { dir: oracleDir, auto: true },
      },
    }, root);

    const missing = await inspectOracleStatus(spec, { sourceFingerprint: 'fp-1' });
    expect(missing.exists).toBe(false);
    expect(missing.fresh).toBe(false);
    expect(missing.staleReason).toBe('missing');

    await writeFile(join(oracleDir, 'runner.mjs'), 'process.exit(0);\n', 'utf8');
    const meta = makeMetadata();
    await writeOracleMetadata(oracleDir, meta);

    const uncertified = await inspectOracleStatus(spec, { sourceFingerprint: 'fp-1' });
    expect(uncertified.valid).toBe(true);
    expect(uncertified.fresh).toBe(false);
    expect(uncertified.staleReason).toBe('uncertified');

    const digestNow = await computeOracleDigest(oracleDir);
    await writeOracleMetadata(oracleDir, {
      ...meta,
      provenance: {
        sourceFingerprint: 'fp-1',
        oracleDigest: digestNow,
        certifiedAt: '2026-01-01T00:00:00.000Z',
        status: 'certified',
        negativeControlExitCode: 1,
        traceability: {
          mappedCommunities: 2,
          totalCommunities: 2,
          mappedEntryPoints: 1,
          totalEntryPoints: 1,
          unmappedCommunities: [],
        },
      },
    });

    const fresh = await inspectOracleStatus(spec, { sourceFingerprint: 'fp-1' });
    expect(fresh.fresh).toBe(true);
    expect(fresh.currentDigest).toBe(digestNow);

    const sourceChanged = await inspectOracleStatus(spec, { sourceFingerprint: 'fp-2' });
    expect(sourceChanged.fresh).toBe(false);
    expect(sourceChanged.staleReason).toBe('source-changed');

    await writeFile(join(oracleDir, 'runner.mjs'), 'process.exit(1);\n', 'utf8');
    const modified = await inspectOracleStatus(spec, { sourceFingerprint: 'fp-1' });
    expect(modified.fresh).toBe(false);
    expect(modified.staleReason).toBe('oracle-modified');

    const runtime = await resolveRuntimeOracle(spec, { sourceFingerprint: 'fp-1' });
    expect(runtime).toMatchObject({
      command: 'node $RAA_ORACLE_DIR/runner.mjs',
      confinement: 'confined',
      extraEnv: { RAA_ORACLE_DIR: spec.target.oracle && 'dir' in spec.target.oracle ? spec.target.oracle.dir : '' },
    });
    expect(runtime?.readablePaths).toContain(spec.target.oracle && 'dir' in spec.target.oracle ? spec.target.oracle.dir : '');
  });
});
