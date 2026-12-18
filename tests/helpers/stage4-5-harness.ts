/**
 * Shared test harness for Stage 4 & Stage 5 convergence, remediation, audit,
 * and finalization tests.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AamfRuntime, type AamfRuntimeOptions } from '../../src/pipeline/index.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type CompilationUnitSpec,
  type GateFinding,
  type SandboxExecRequest,
  type SandboxExecResult,
} from '../../src/spec/index.js';
import {
  MockBackendAdapter,
  createFakeSourceIndexService,
  createMockSandbox,
  makeStandardAgentHandler,
  writeTargetFile,
  type AgentHandlerContext,
  type AgentHandlerResponse,
  type FakeSourceFileSpec,
} from './chaos-pipeline-harness.js';
import { createKeyedFakeWorkspace } from './fake-git-workspace.js';
import { newMemoryWorkspaceRoot } from './memory-workspace-fs.js';
import { replayDependencyGraphCommand, replayWorkspaceDependencyGraph } from './dependency-graphs.js';
import { replaySourcePolicy, replaySourcePolicyCommand } from './source-policy.js';

export { writeTargetFile, type AgentHandlerContext, type AgentHandlerResponse };

export const PUBLIC_BOUNDARY_TWO_UNITS: readonly CompilationUnitSpec[] = [
  {
    id: 'core',
    name: 'Core',
    targetPath: 'crates/core',
    sourceFiles: ['src/core.c'],
    dependsOn: [],
    isPublicBoundary: true,
    externalContract: 'core C ABI',
  },
  {
    id: 'app',
    name: 'App',
    targetPath: 'crates/app',
    sourceFiles: ['src/app.c'],
    dependsOn: ['core'],
    isPublicBoundary: true,
    externalContract: 'app C ABI',
  },
];

export const SIMPLE_TWO_UNITS: readonly CompilationUnitSpec[] = [
  { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
  { id: 'u2', name: 'Engine', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: ['u1'] },
];

const DEFAULT_AUDIT_FILES = PUBLIC_BOUNDARY_TWO_UNITS.flatMap((u) =>
  [`${u.targetPath}/src/impl_${u.id}.rs`, `${u.targetPath}/src/lib.rs`],
);

export function makePassingAudit(
  files: readonly string[] = DEFAULT_AUDIT_FILES,
  symbols: readonly string[] = ['run_core'],
  summary = 'Audit passed',
): AgentHandlerResponse {
  return {
    json: {
      status: 'completed',
      summary,
      outputFiles: [],
      coverage: { checkedFiles: [...files], checkedSymbols: [...symbols] },
      findings: [],
    },
  };
}

export function makeFailingAudit(
  findings: readonly GateFinding[],
  files: readonly string[] = DEFAULT_AUDIT_FILES,
  symbols: readonly string[] = ['run_core'],
  summary = 'Audit found blocking defects',
): AgentHandlerResponse {
  const normalizedFindings = findings.map((f) =>
    (f.severity === 'critical' || f.severity === 'major')
    && (!f.repairPaths || f.repairPaths.length === 0)
      ? { ...f, repairPaths: [f.filePath ?? files[0] ?? 'Cargo.toml'] }
      : f,
  );
  return {
    json: {
      status: 'completed',
      summary,
      outputFiles: [],
      coverage: { checkedFiles: [...files], checkedSymbols: [...symbols] },
      findings: normalizedFindings,
    },
  };
}

export function makeResolverOk(
  summary: string,
  extra?: {
    readonly resolvedFindingIds?: readonly string[];
    readonly unresolvedFindingIds?: readonly string[];
    readonly modifiedFiles?: readonly string[];
    readonly notes?: string;
    readonly status?: 'completed' | 'failed';
  },
): AgentHandlerResponse {
  return {
    json: {
      status: extra?.status ?? 'completed',
      summary,
      outputFiles: extra?.modifiedFiles ? [...extra.modifiedFiles] : [],
      resolvedFindingIds: extra?.resolvedFindingIds ? [...extra.resolvedFindingIds] : [],
      unresolvedFindingIds: extra?.unresolvedFindingIds ? [...extra.unresolvedFindingIds] : [],
      ...(extra?.notes ? { notes: extra.notes } : {}),
    },
  };
}

export function isStage5AuditRequest(req: AgentHandlerContext): boolean {
  return req.role === 'auditor' && req.prompt.includes('Cross-Unit Final Audit Scope');
}

export function isStage5ConfirmationRequest(req: AgentHandlerContext): boolean {
  return req.role === 'auditor' && req.prompt.includes('Open Blocking Findings Requiring Verdict');
}

export function extractStage5ObligationIds(prompt: string): string[] {
  const section = prompt.split('### Assigned Obligation Records\n\n')[1]?.split(/\n###? /)[0];
  return [...(section?.matchAll(/^- `([^`\n]+)` \(/gm) ?? [])].map((match) => match[1]!);
}

export function makeStage5ObligationVerdictResponse(
  ids: readonly string[],
  checkedFile: string,
): AgentHandlerResponse {
  return makeConfirmAudit(ids.map((findingId) => ({
    findingId, status: 'confirmed-fixed', evidence: `Verified ${findingId} in ${checkedFile}`,
  })), { files: [checkedFile] });
}

export function extractConfirmOpenFindingIds(prompt: string): string[] {
  const marker = '### Open Blocking Findings Requiring Verdict';
  const startIdx = prompt.indexOf(marker);
  if (startIdx < 0) return [];
  const after = prompt.slice(startIdx + marker.length);
  const nextSection = after.search(/\n##[#]?\s/);
  const block = nextSection >= 0 ? after.slice(0, nextSection) : after;
  const ids: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    const m = /^-\s+`([^`]+)`\s+\[/.exec(line.trim());
    if (m?.[1]) ids.push(m[1]);
  }
  return ids;
}

export function makeConfirmAudit(
  verdicts: readonly {
    readonly findingId: string;
    readonly status: 'confirmed-fixed' | 'incomplete' | 'invalid';
    readonly evidence: string;
  }[],
  options?: {
    readonly findings?: readonly GateFinding[];
    readonly files?: readonly string[];
    readonly symbols?: readonly string[];
    readonly summary?: string;
  },
): AgentHandlerResponse {
  const findings = (options?.findings ?? []).map((f) =>
    (f.severity === 'critical' || f.severity === 'major')
    && (!f.repairPaths || f.repairPaths.length === 0)
      ? { ...f, repairPaths: [f.filePath ?? options?.files?.[0] ?? 'Cargo.toml'] }
      : f,
  );
  const hasIncomplete = verdicts.some((v) => v.status === 'incomplete');
  const hasBlocking = findings.some((f) => f.severity === 'critical' || f.severity === 'major');
  const passed = !hasIncomplete && !hasBlocking;
  return {
    json: {
      status: 'completed',
      summary: options?.summary ?? (passed ? 'Confirmation passed' : 'Confirmation found open items'),
      outputFiles: [],
      coverage: {
        checkedFiles: [...(options?.files ?? ['crates/core/src/impl_core.rs'])],
        checkedSymbols: [...(options?.symbols ?? ['run_core'])],
      },
      findings,
      verdicts: [...verdicts],
    },
  };
}

export function makeStage5AuditResponse(
  req: AgentHandlerContext,
  remainingFindings: readonly GateFinding[],
  files: readonly string[] = DEFAULT_AUDIT_FILES,
  symbols: readonly string[] = ['run_core'],
): AgentHandlerResponse {
  if (isStage5ConfirmationRequest(req)) {
    const openIds = extractConfirmOpenFindingIds(req.prompt);
    const remainingIds = new Set(remainingFindings.map((f) => f.id));
    const verdicts = openIds.map((findingId) =>
      remainingIds.has(findingId)
        ? { findingId, status: 'incomplete' as const, evidence: `Defect ${findingId} still present in live tree` }
        : { findingId, status: 'confirmed-fixed' as const, evidence: `Verified ${findingId} fixed in live tree` },
    );
    return makeConfirmAudit(verdicts, { files, symbols });
  }
  return remainingFindings.length > 0
    ? makeFailingAudit(remainingFindings, files, symbols)
    : makePassingAudit(files, symbols);
}

export interface Stage45WorkspaceOptions {
  readonly label: string;
  readonly units?: readonly CompilationUnitSpec[];
  readonly withOracle?: boolean;
  readonly maxConvergenceRounds?: number;
  readonly maxFinalRetries?: number;
  readonly stage4ParallelWidth?: number;
  readonly concurrency?: number;
  readonly policy?: Record<string, unknown>;
  readonly sourceExtra?: Record<string, unknown>;
}

export function createStage45Harness(scratchSubdir: string) {
  const scratchRoot = join(newMemoryWorkspaceRoot(), scratchSubdir);
  const createdDirs: string[] = [];
  const fakeWs = createKeyedFakeWorkspace();

  async function makeTestDir(label: string): Promise<string> {
    const dir = join(scratchRoot, `${label}-${randomUUID().slice(0, 8)}`);
    await mkdir(dir, { recursive: true });
    createdDirs.push(dir);
    return dir;
  }

  async function cleanup(): Promise<void> {
    fakeWs.clear();
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    await rm(scratchRoot, { recursive: true, force: true }).catch(() => undefined);
  }

  async function setupWorkspace(options: Stage45WorkspaceOptions) {
    const units = options.units ?? PUBLIC_BOUNDARY_TWO_UNITS;
    const root = await makeTestDir(options.label);
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    const sourceSpecs: FakeSourceFileSpec[] = [];
    for (let i = 0; i < units.length; i++) {
      const unit = units[i]!;
      const srcPath = unit.sourceFiles[0]!;
      const sym = `${unit.id}_fn`;
      await writeFile(join(sourceDir, srcPath), `int ${sym}(int x) { return x + ${i + 1}; }\n`);
      sourceSpecs.push({
        path: srcPath,
        symbolName: sym,
        ...(unit.dependsOn.length > 0
          ? { calls: unit.dependsOn.map((d) => `${d}_fn`) }
          : {}),
      });
    }

    const makeSpec = () =>
      parseMigrationSpec({
        projectName: options.label,
        source: { path: sourceDir, language: 'c', ...(options.sourceExtra ?? {}) },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: {
            build: 'mock-build', lint: 'mock-lint', test: 'mock-test',
            unitBoundaryCheck: 'mock-boundary-check {unit}', dependencyGraph: replayDependencyGraphCommand,
          },
        },
        ...(options.withOracle !== false
          ? { oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' } }
          : {}),
        verification: {
          sampleRate: 0,
          maxConvergenceRounds: options.maxConvergenceRounds ?? 6,
          ...(options.maxFinalRetries !== undefined ? { maxFinalRetries: options.maxFinalRetries } : {}),
          stage4ParallelWidth: options.stage4ParallelWidth ?? 1,
        },
        policy: { sourcePolicyCommand: replaySourcePolicyCommand, ...options.policy },
        agents: {
          runtime: 'replay',
          concurrency: options.concurrency ?? Math.max(2, options.stage4ParallelWidth ?? 1),
        },
        pipeline: {
          stateDir,
        },
      });

    const spec = makeSpec();
    const sourceIndexService = createFakeSourceIndexService(sourceDir, sourceSpecs);

    const makeRuntime = (
      overrides?: Partial<
        Record<AgentRole, (ctx: AgentHandlerContext) => Promise<AgentHandlerResponse>>
      >,
      onOfflineExec?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>,
      extraOpts?: Pick<AamfRuntimeOptions, 'logger' | 'recipe' | 'createGitRepo'>,
    ) => {
      const handler = makeStandardAgentHandler([...units], {
        auditor: async (req) => makePassingAudit(req.unitId
          ? [`crates/${req.unitId}/src/impl_${req.unitId}.rs`, `crates/${req.unitId}/src/lib.rs`]
          : ['Cargo.toml']),
        implementer: async (req) => {
          const unitId = req.unitId!;
          const file = `crates/${unitId}/src/impl_${unitId}.rs`;
          await writeTargetFile(req.cwd, file, `pub fn run_${unitId}() -> i32 { 1 }\n`);
          return {
            json: {
              status: 'completed',
              summary: `Implemented ${unitId}`,
              taskId: req.taskId!,
            },
          };
        },
        ...overrides,
      });
      return new AamfRuntime(makeSpec(), {
        ...fakeWs.runtimeOptions,
        runId: `run-${options.label}`,
        sandbox: createMockSandbox(handler, async (req) =>
          replaySourcePolicy(req) ?? await onOfflineExec?.(req) ?? await replayWorkspaceDependencyGraph(req, units.map(unit => unit.targetPath))),
        backend: new MockBackendAdapter(),
        sourceIndexService,
        ...(extraOpts?.logger ? { logger: extraOpts.logger } : {}),
        ...(extraOpts?.recipe ? { recipe: extraOpts.recipe } : {}),
        ...(extraOpts?.createGitRepo ? { createGitRepo: extraOpts.createGitRepo } : {}),
      });
    };

    return { root, sourceDir, targetDir, stateDir, spec, makeSpec, makeRuntime };
  }

  return { makeTestDir, cleanup, setupWorkspace, fakeWs };
}
