import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SourceIndexService } from '../../../src/analysis/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { RunLedger, SandboxService } from '../../../src/workspace/index.js';
import { createMigrationFixture, writeFixture } from '../../helpers/migration-fixture.js';

it.each([1, 2])('uses real SCIP and Node verification with synthetic agent edits (increment by %i)', async addend => {
  const root = await mkdtemp(join(tmpdir(), 'aamf-real-toolchain-'));
  try {
    const h = await createMigrationFixture(root, 'javascript', false);
    await writeFixture(h.sourcePath, 'increment.ts', [
      'function bump(x: number) { return x + 1; }',
      'export function increment(x: number) { return bump(x); }',
      '',
    ].join('\n'));
    await writeFixture(h.sourcePath, 'tsconfig.json', '{"include":["increment.ts"]}\n');
    await writeFixture(h.sourcePath, 'package.json', '{"name":"scip-fixture","version":"1.0.0","type":"module"}\n');
    h.script.agent('architect', { stage: 1 }, ({ request }) => {
      expect(request.prompt.combinedPrompt).toContain('increment.ts');
      return {
        output: {
          status: 'completed', summary: 'Plan from native SCIP graph', outputFiles: [], patterns: 'Translate increment.',
          units: [{ id: 'core', name: 'Core', targetPath: 'packages/core', sourceFiles: ['increment.ts'], dependsOn: [] }],
          boundaryContracts: [], ownershipSketch: {}, risks: [],
        },
      };
    });
    h.script.agent('implementer', { stage: 3 }, ({ request }) => ({
      output: {
        status: 'completed', summary: 'Port plus independently executed assertion', outputFiles: [],
        taskId: request.taskId!, implementedFiles: [h.targetFile], testFiles: [h.testFile], dischargedPlaceholders: [],
      },
      edits: [{ path: h.targetFile, content: h.output(addend) }, {
        path: h.testFile,
        content: [
          'import { test } from "node:test";',
          'import assert from "node:assert/strict";',
          'import { increment } from "./increment.js";',
          'test("increment meets the contract", () => assert.equal(increment(41), 42));',
        ].join('\n'),
      }],
    }));
    if (addend === 1) {
      h.audit(3, 2);
      h.audit(5);
      h.finalize();
    }

    const build = 'node --check aamf-node-test-reporter.mjs';
    const lint = 'node --check packages/core/src/increment.js';
    const test = 'node --test --test-reporter=./aamf-node-test-reporter.mjs';
    const spec = parseMigrationSpec({
      ...h.spec,
      source: { ...h.spec.source, language: 'typescript', include: ['**/*.ts'] },
      target: { ...h.spec.target, commands: { build, unitBuild: build, lint, test, unitTest: test } },
    });
    const sourceIndex = new SourceIndexService({ stateDir: h.stateDir, startMcpServer: false });
    const native = new SandboxService({
      confinementEnabled: false,
      protectedRoots: {
        sourceRoot: h.sourcePath, stateDir: h.stateDir, operatorRoot: h.targetPath, gitDir: join(h.targetPath, '.git'),
      },
      scratchBaseDir: join(root, 'command-scratch'),
    });
    const runtime = new AamfRuntime(spec, {
      sourceIndexService: {
        async index(input) {
          const index = await sourceIndex.index(input);
          expect(index.graph.files.some(file => file.path === 'increment.ts')).toBe(true);
          return index;
        },
      },
      backend: h.script.backend,
      sandbox: {
        confined: false,
        exec: request => request.profile === 'offline-verify' && [build, lint, test].includes(request.command)
          ? native.exec(request) : h.script.sandbox.exec(request),
      },
      targetLockDir: join(root, 'locks'),
      enableTargetIndex: false,
    });
    if (addend === 1) await expect(runtime.run()).resolves.toMatchObject({ status: 'completed' });
    else await expect(runtime.run()).rejects.toThrow();
    h.script.assertComplete();
    const ledger = new RunLedger(join(h.stateDir, 'run.db'), { readOnly: true });
    try {
      const observed = ledger.listGateResults().filter(gate => gate.evidence?.testRunner === 'node');
      expect(observed.length).toBeGreaterThan(0);
      if (addend === 1) {
        expect(observed.some(gate => gate.passed && gate.evidence?.testsPassed === 1)).toBe(true);
        expect(ledger.getSafePoint('final')).toBeDefined();
      } else {
        expect(observed.some(gate => !gate.passed && gate.evidence?.testsFailed === 1)).toBe(true);
        expect(ledger.getSafePoint('final')).toBeUndefined();
        expect(ledger.listTasks().map(task => task.status)).not.toContain('integrated');
      }
    } finally { ledger.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
