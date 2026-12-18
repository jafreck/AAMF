import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type TestContext } from 'vitest';
import type { ArchitectOutput } from '../../src/agents/role-schemas.js';
import { NODE_TEST_REPORTER } from '../../src/languages/node-test-reporter.js';
import { AamfRuntime } from '../../src/pipeline/index.js';
import type { MigrationSpec, SandboxExecRequest } from '../../src/spec/index.js';
import { GitWorkspaceRepo, RunLedger, SandboxService } from '../../src/workspace/index.js';
import { createMigrationFixture, writeFixture } from './migration-fixture.js';
import type { AgentSelector, WorkspaceEdit } from './scripted-migration-io.js';
import { coverageFixtureIndex } from './coverage-fixtures-index.js';
import { readAssignedAuditFiles } from './deferred-audit-fixture.js';

export const coverageReply: { status: 'completed'; summary: string; outputFiles: string[] } = {
  status: 'completed', summary: 'Synthetic migration', outputFiles: [],
};
export const shellArg = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
export const node = shellArg(process.execPath);

export function requireCoverageTools(context: TestContext, tools: readonly string[]): void {
  for (const command of tools) {
    const result = spawnSync(command, ['--version'], {
      encoding: 'utf8', timeout: 5000, env: { ...process.env, RUSTUP_AUTO_INSTALL: '0' },
    });
    if (result.error || result.status !== 0) {
      context.skip(true, `Native toolchain unavailable: ${command} --version (${result.error?.message ?? result.stderr.trim()})`);
    }
  }
}

export async function nativeCoverageFixture(
  files: Parameters<typeof coverageFixtureIndex>[0], language: 'typescript' | 'javascript' = 'javascript',
) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'aamf-coverage-fixtures-'));
  const f = await createMigrationFixture(root, language, false);
  const native = new SandboxService({
    confinementEnabled: false,
    protectedRoots: {
      sourceRoot: f.sourcePath, stateDir: f.stateDir, operatorRoot: f.targetPath, gitDir: join(f.targetPath, '.git'),
    },
    scratchBaseDir: join(root, 'command-scratch'),
  });
  const sourceIndexService = coverageFixtureIndex(files);
  const observations: { command: string; exitCode: number; stderr: string; profile: string | undefined }[] = [];
  async function localScratch() {
    const path = join(root, 'command-scratch', randomUUID());
    await mkdir(path, { recursive: true });
    return path;
  }
  return {
    ...f, root, observations,
    command(name: string, script: string) {
      const path = join(root, name);
      return writeFixture(root, name, script).then(() => `${node} ${shellArg(path)}`);
    },
    async testCommand(script: string) {
      await writeFixture(root, 'independent.test.mjs', script);
      await writeFixture(root, 'test-reporter.mjs', NODE_TEST_REPORTER);
      return `${node} --test --test-reporter=${shellArg(join(root, 'test-reporter.mjs'))} ${shellArg(join(root, 'independent.test.mjs'))}`;
    },
    runtime(spec: MigrationSpec, allowed: (command: string, args: SandboxExecRequest['args']) => boolean) {
      return new AamfRuntime(spec, {
        sourceIndexService, backend: f.script.backend,
        sandbox: {
          confined: false,
          async exec(request) {
            if (request.profile !== 'offline-verify' || !allowed(request.command, request.args)) return f.script.sandbox.exec(request);
            const scratch = await localScratch();
            const result = await native.exec({ ...request, env: { ...request.env, TMPDIR: scratch, RUSTUP_AUTO_INSTALL: '0' } });
            observations.push({
              command: request.command, exitCode: result.exitCode, stderr: result.stderr,
              profile: request.env?.['AAMF_BUILD_PROFILE'],
            });
            return result;
          },
        },
        targetLockDir: join(root, 'locks'),
      });
    },
    propose(units: ArchitectOutput['units'], extras: Pick<ArchitectOutput, 'submoduleSplits'> = {}) {
      f.script.agent('architect', { stage: 1 }, () => ({
        output: { ...coverageReply, units, patterns: 'Preserve the source behavior.', boundaryContracts: [], risks: [], ...extras },
      }));
    },
    implement(edits: readonly WorkspaceEdit[], selector: { unitId?: string; taskId?: string } = {}) {
      f.script.agent('implementer', { stage: 3, ...selector }, ({ request }) => {
        if (!request.taskId) throw new Error('Implementer dispatch lacks a task ID');
        return { output: { ...coverageReply, taskId: request.taskId }, edits };
      });
    },
    audits(paths: readonly string[], stage: 3 | 5, count = 1, selector: AgentSelector = {}) {
      f.script.agent('auditor', { stage, ...selector }, async ({ exec }) => ({
        output: { ...coverageReply, coverage: { checkedFiles: [...new Set([...paths, ...await readAssignedAuditFiles(exec)])], checkedSymbols: [] }, findings: [] },
      }), count);
    },
    read<T>(read: (ledger: RunLedger) => T): T {
      const ledger = new RunLedger(join(f.stateDir, 'run.db'), { readOnly: true });
      try { return read(ledger); } finally { ledger.close(); }
    },
    async exportFinal(runtime: AamfRuntime, runId: string, treeOid: string) {
      const ref = 'refs/heads/coverage-final';
      const delivery = await runtime.export('safe:final', { ref });
      const repo = new GitWorkspaceRepo({ runId, targetRoot: f.targetPath, stateDir: f.stateDir });
      expect(await repo.getRef(ref)).toBe(delivery.commitOid);
      const deliveredTree = await repo.getCommitTree(delivery.commitOid);
      expect(deliveredTree).toBe(treeOid);
      const checkout = join(root, 'export');
      await mkdir(checkout);
      await repo.materializeTreeToDir(deliveredTree, checkout);
      return checkout;
    },
    async execute(command: string, args: readonly string[], cwd: string) {
      const result = await native.exec({
        command, args: [...args], cwd, profile: 'offline-verify', env: { TMPDIR: await localScratch() },
      });
      expect(result.exitCode, result.stderr).toBe(0);
      return result.stdout;
    },
    async close() { await rm(root, { force: true, recursive: true }); },
  };
}
