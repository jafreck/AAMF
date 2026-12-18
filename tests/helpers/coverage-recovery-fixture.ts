import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackendCommandRequest } from '../../src/agents/index.js';
import type { AuditorOutput } from '../../src/agents/role-schemas.js';
import type { GateFinding } from '../../src/spec/contracts.js';
import { parseMigrationSpec, type CompilationUnitSpec, type SandboxExecutor } from '../../src/spec/index.js';
import { RunLedger } from '../../src/workspace/index.js';
import { fixtureSourceIndex } from './fixture-source-index.js';
import { createMigrationFixture, writeFixture } from './migration-fixture.js';
import { readAssignedAuditFiles } from './deferred-audit-fixture.js';
import { processResult, type ScriptedMigrationIO } from './scripted-migration-io.js';

export const complete = { status: 'completed', summary: 'Fixture response', outputFiles: [] } as const;
export const resolverComplete = { ...complete, outputFiles: [], resolvedFindingIds: [], unresolvedFindingIds: [] };
export const repairMarker = '// REPAIRED\n';
export const extraUnitPath = (id: string) => `packages/${id}/src/${id}.ts`;

export async function makeRecoveryDirectory() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'aamf-coverage-recovery-'));
  return { root, close: () => rm(root, { recursive: true, force: true }) };
}

export function readRecoveryLedger<T>(root: string, fn: (ledger: RunLedger) => T): T {
  const ledger = new RunLedger(join(root, 'state', 'run.db'), { readOnly: true });
  try { return ledger.readSnapshot(() => fn(ledger)); }
  finally { ledger.close(); }
}

export async function recoveryFixture(
  root: string,
  options: { seed?: boolean; multi?: boolean; independent?: boolean; rounds?: number; deliverable?: string } = {},
) {
  const seed = options.seed ?? true;
  const fixture = await createMigrationFixture(root, 'typescript', seed);
  const extraIds = options.multi ? ['api', ...(options.independent ? ['support'] : [])] : [];
  const sourceFiles = [
    { path: 'increment.py', symbolName: 'increment' },
    ...extraIds.map(id => ({ path: `${id}.py`, symbolName: id, calls: id === 'api' ? ['increment'] : [] })),
  ];
  const units: CompilationUnitSpec[] = [
    { id: 'core', name: 'Core', targetPath: 'packages/core', sourceFiles: ['increment.py'], dependsOn: [] },
    ...extraIds.map(id => ({
      id, name: id, targetPath: `packages/${id}`, sourceFiles: [`${id}.py`],
      dependsOn: id === 'api' ? ['core'] : [], isPublicBoundary: true,
    })),
  ];
  if (seed) {
    for (const id of extraIds) await writeFixture(fixture.sourcePath, `${id}.py`, `def ${id}(x):\n    return x + 1\n`);
    if (options.deliverable) await writeFixture(fixture.sourcePath, 'reference.dat', 'deliverable fixture\n');
  }
  const spec = parseMigrationSpec({
    ...fixture.spec,
    source: {
      ...fixture.spec.source,
      ...(options.deliverable ? { assets: [{ path: 'reference.dat', role: 'deliverable', targetPath: options.deliverable }] } : {}),
    },
    verification: { ...fixture.spec.verification, maxConvergenceRounds: options.rounds ?? 2, maxFinalRetries: 0 },
  });
  const targets = [fixture.targetFile, ...extraIds.map(extraUnitPath)];
  return {
    ...fixture, spec, targets,
    sourceIndexService: options.multi ? fixtureSourceIndex(sourceFiles) : fixture.sourceIndexService,
    prime() {
      if (!options.multi) fixture.architect();
      else {
        fixture.script.agent('architect', { stage: 1 }, () => ({
          output: { ...complete, outputFiles: [], units, patterns: 'Translate functions.', boundaryContracts: [], risks: [] },
        }));
      }
      if (options.deliverable) {
        const path = options.deliverable;
        fixture.script.agent('implementer', { stage: 3, unitId: 'core' }, ({ request }) => ({
          output: { ...complete, outputFiles: [], taskId: request.taskId! },
          edits: [
            { path: fixture.targetFile, content: fixture.output(1) },
            { path: fixture.testFile, content: 'export const expected = 42;\n' },
            { path, content: 'deliverable fixture\n' },
          ],
        }));
      } else fixture.implement();
      for (const id of extraIds) {
        fixture.script.agent('implementer', { stage: 3, unitId: id }, ({ request }) => ({
          output: { ...complete, outputFiles: [], taskId: request.taskId! },
          edits: [{ path: extraUnitPath(id), content: apiBytes(id) }],
        }));
      }
      fixture.script.agent('auditor', { stage: 3 }, async ({ exec }) => ({
        output: auditReply([...new Set([...targets, fixture.testFile, ...await readAssignedAuditFiles(exec)])]),
      }), units.length + extraIds.length);
    },
  };
}

export const apiBytes = (id: string) => `export function ${id}(x: number) { return x + 1; }\n`;
export const readFixtureFile = (cwd: string, path: string) => readFile(join(cwd, path), 'utf8');

export function auditReply(
  files: string[], findings: GateFinding[] = [], extra: Partial<AuditorOutput> = {},
): AuditorOutput {
  return { ...complete, outputFiles: [], coverage: { checkedFiles: files, checkedSymbols: ['increment', 'api'] }, findings, ...extra };
}

export function fixedVerdicts(request: BackendCommandRequest, evidence: string) {
  const section = request.prompt.combinedPrompt.split('### Open Blocking Findings Requiring Verdict\n')[1]?.split(/\n##[#]?\s/)[0] ?? '';
  return [...section.matchAll(/^\s*-\s+`([^`]+)`\s+\[/gm)]
    .map(match => ({ findingId: match[1]!, status: 'confirmed-fixed' as const, evidence }));
}

export function exposeStage5Audits(
  script: ScriptedMigrationIO,
  audit: (request: BackendCommandRequest, cwd: string) => AuditorOutput | Promise<AuditorOutput>,
) {
  return {
    ...script.backend,
    buildCommand(request: BackendCommandRequest) {
      if (request.role === 'auditor' && request.dispatch?.stage === 5) {
        const { scope } = request.dispatch;
        script.agent('auditor', { stage: 5, scope }, async ({ request: dispatched, exec }) => ({
          output: await audit(dispatched, exec.cwd),
        }));
      }
      return script.backend.buildCommand(request);
    },
  };
}

export function recoverySandbox(script: ScriptedMigrationIO, run: (
  request: Parameters<SandboxExecutor['exec']>[0],
) => ReturnType<SandboxExecutor['exec']> | undefined): SandboxExecutor {
  return { ...script.sandbox, async exec(request) { return run(request) ?? script.sandbox.exec(request); } };
}

export function pathFinding(id: string, path: string, evidencePath = path): GateFinding {
  return { id, severity: 'critical', category: 'parity', message: `${id} behavior differs`, filePath: evidencePath, line: 1, repairPaths: [path] };
}

export function failedOracle(findings: GateFinding[], logs = '') {
  return processResult(`AAMF_ORACLE_FINDINGS_V1 ${JSON.stringify({ findings })}\n${logs}`, 1);
}
