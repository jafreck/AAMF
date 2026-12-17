/**
 * Shared deterministic test harness for Stage 4/5 convergence progress & visualizer tests.
 */

import { randomUUID } from 'node:crypto';
import { get as httpGet, request as httpRequest } from 'node:http';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  MigrationVisualizerServer,
  ProgressSnapshot,
} from '../../src/observability/index.js';
import type { FrozenPlan } from '../../src/spec/contracts.js';
import type { RunLedger } from '../../src/workspace/index.js';

export function makePlan(): FrozenPlan {
  return {
    planHash: 'p'.repeat(64),
    units: [
      { id: 'core', name: 'Core', targetPath: 'pkg/core', sourceFiles: ['core.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'pkg/api', sourceFiles: ['api.c'], dependsOn: ['core'] },
    ],
    tasks: [
      {
        id: 't1',
        unitId: 'core',
        name: 'Core Impl',
        description: 'Migrate core',
        sourceFiles: ['core.c'],
        symbolNames: ['core_fn'],
        ownedPaths: ['pkg/core/lib.rs'],
        dependsOn: [],
        difficulty: 'low',
        estimatedLines: 80,
        acceptanceCriteria: [],
      },
      {
        id: 't2',
        unitId: 'api',
        name: 'API Impl',
        description: 'Migrate api',
        sourceFiles: ['api.c'],
        symbolNames: ['api_fn'],
        ownedPaths: ['pkg/api/lib.rs'],
        dependsOn: ['t1'],
        difficulty: 'medium',
        estimatedLines: 120,
        acceptanceCriteria: [],
      },
    ],
    effectiveParallelWidth: 1,
    serializationRatio: 0.5,
    createdAt: '2026-12-14T10:00:00.000Z',
  };
}

export function recordVerificationPass(
  ledger: RunLedger,
  generation: number,
  opts: {
    readonly scopeId?: string;
    readonly treeOid: string;
    readonly createdAt: string;
    readonly oraclePassed: boolean;
    readonly oracleFindings?: Array<{
      readonly id: string;
      readonly severity: 'critical' | 'major' | 'minor';
      readonly category: string;
      readonly message: string;
      readonly filePath?: string;
      readonly line?: number;
    }>;
  },
): void {
  const scopeId = opts.scopeId ?? 'verified';
  const stagePrefix = scopeId === 'oracle' ? 'stage4' : 'stage5';
  for (const suffix of ['build', 'lint', 'test']) {
    const gateName = `${scopeId}-${suffix}`;
    recordFixtureGate(ledger, generation, {
      id: `${stagePrefix}:${scopeId}:${gateName}:${randomUUID().slice(0, 8)}`,
      scopeKind: 'stage',
      scopeId,
      gateName,
      treeOid: opts.treeOid,
      passed: true,
      findings: [],
      createdAt: opts.createdAt,
    });
  }
  recordFixtureGate(ledger, generation, {
    id: `${stagePrefix}:${scopeId}:oracle-verify:${randomUUID().slice(0, 8)}`,
    scopeKind: 'stage',
    scopeId,
    gateName: 'oracle-verify',
    treeOid: opts.treeOid,
    passed: opts.oraclePassed,
    findings: opts.oracleFindings ?? [],
    createdAt: opts.createdAt,
  });
}

export function httpGetText(url: string): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(url, { method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        resolvePromise({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf-8'),
        });
      });
    });
    req.on('error', rejectPromise);
    req.end();
  });
}

export function waitForSseSnapshot(
  url: string,
  predicate: (snap: ProgressSnapshot) => boolean,
  timeoutMs = 5000,
): { readonly promise: Promise<ProgressSnapshot>; readonly close: () => void } {
  let buffer = '';
  let settled = false;
  let resolveFn!: (snap: ProgressSnapshot) => void;
  let rejectFn!: (err: Error) => void;

  const promise = new Promise<ProgressSnapshot>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });

  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectFn(new Error('Timed out waiting for matching SSE Stage 4 snapshot'));
    }
  }, timeoutMs);

  const req = httpGet(url, (res) => {
    res.setEncoding('utf-8');
    res.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n\n');
      while (idx >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
        if (dataLine && !settled) {
          try {
            const parsed = JSON.parse(dataLine.slice('data: '.length)) as { snapshot: ProgressSnapshot };
            if (predicate(parsed.snapshot)) {
              settled = true;
              clearTimeout(timer);
              resolveFn(parsed.snapshot);
            }
          } catch {
            // Ignore malformed frame
          }
        }
        idx = buffer.indexOf('\n\n');
      }
    });
  });

  return {
    promise,
    close() {
      clearTimeout(timer);
      req.destroy();
    },
  };
}

export function createStage4ProgressHarness(subdir: string) {
  const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'observability-tests', subdir);
  const createdDirs: string[] = [];
  const activeServers: MigrationVisualizerServer[] = [];

  async function makeTempDir(label: string): Promise<string> {
    const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
    await mkdir(dir, { recursive: true });
    createdDirs.push(dir);
    return dir;
  }

  async function cleanup(): Promise<void> {
    while (activeServers.length > 0) {
      const srv = activeServers.pop()!;
      await srv.close().catch(() => undefined);
    }
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return {
    activeServers,
    makeTempDir,
    cleanup,
  };
}
import { recordFixtureGate } from './gate-receipts.js';
