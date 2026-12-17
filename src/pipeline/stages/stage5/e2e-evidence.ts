/**
 * Stage 5 E2E regression-test evidence: explicit test-path protection across
 * every Stage 5 resolver candidate and production-defect evidence forwarding
 * for `e2e-tester` outcomes reported as `failed` or `needs-review`.
 *
 * @module pipeline/stages/stage5/e2e-evidence
 */

import { z } from 'zod';
import { E2eSuiteRecordSchema, type E2eTesterOutput } from '../../../agents/role-schemas.js';
import type { GateFinding, GateResult } from '../../../spec/contracts.js';
import { isTestFilePath } from '../../../verification/static-gates.js';
import { normalizeRepoRelativePath, overlayScopedDelta } from '../../../workspace/paths.js';
import type { WorkspaceGitRepo } from '../../../workspace/index.js';
import { MAX_STAGE5_REPAIR_DIAG_CHARS } from './cold-repair.js';

export const E2eProtectionSchema = z.object({
  testPaths: z.array(z.string().min(1)),
  suites: z.array(E2eSuiteRecordSchema),
}).strict();

export const E2eEvidenceSchema = E2eProtectionSchema.extend({
  status: z.enum(['failed', 'needs-review']),
  summary: z.string().min(1),
  notes: z.string().optional(),
}).strict();

export type E2eProtection = z.infer<typeof E2eProtectionSchema>;
export type E2eEvidence = z.infer<typeof E2eEvidenceSchema>;

/** Rejects a candidate tree; returns the violation message or `undefined` when acceptable. */
export type Stage5CandidateGuard = (baseTree: string, candidateTree: string) => Promise<string | undefined>;

type TreeReader = Pick<WorkspaceGitRepo, 'diffTrees' | 'readTreeEntries' | 'readBlob'>;

export const E2E_EVIDENCE_GATE_NAME = 'final-e2e-tester-agent';

/** Explicitly reported suite files plus test-path output files; nothing is inferred from file contents. */
export function e2eProtectionFromOutput(output: E2eTesterOutput): E2eProtection {
  const testPaths = new Set<string>();
  const suites: E2eTesterOutput['suites'] = [];
  for (const suite of output.suites) {
    const filePath = normalizeRepoRelativePath(suite.filePath);
    if (!filePath) continue;
    testPaths.add(filePath);
    suites.push({ ...suite, filePath });
  }
  for (const raw of output.outputFiles) {
    const path = normalizeRepoRelativePath(raw);
    if (path && isTestFilePath(path)) testPaths.add(path);
  }
  return { testPaths: [...testPaths].sort(), suites };
}

export function e2eEvidenceFromOutput(output: E2eTesterOutput): E2eEvidence | undefined {
  if (output.status !== 'failed' && output.status !== 'needs-review') return undefined;
  return {
    ...e2eProtectionFromOutput(output),
    status: output.status,
    summary: output.summary,
    ...(output.notes ? { notes: output.notes } : {}),
  };
}

/**
 * Keep only edits to explicitly reported E2E test files from a defect-reporting
 * `e2e-tester` candidate. Suites reported inside production source files are
 * rejected rather than split, so production edits are never promoted as tests.
 */
export async function scopeE2eEvidenceCandidate(
  gitRepo: WorkspaceGitRepo,
  baseTree: string,
  candidateTree: string,
  evidence: E2eEvidence,
): Promise<{ readonly treeOid: string } | { readonly rejection: string }> {
  const diffs = await gitRepo.diffTrees(baseTree, candidateTree);
  const changed = new Set(diffs.map((d) => d.path));
  const mixed = evidence.suites
    .map((suite) => suite.filePath)
    .filter((path) => changed.has(path) && !isTestFilePath(path));
  if (mixed.length > 0) {
    return {
      rejection: `E2E suite(s) reported in production source cannot be promoted as isolated regression tests: ${[...new Set(mixed)].join(', ')}. Put the regression test in a dedicated test file and leave production code unchanged.`,
    };
  }
  const testEdits = diffs
    .filter((d) => d.status !== 'D' && isTestFilePath(d.path) && evidence.testPaths.includes(d.path))
    .map((d) => d.path);
  const treeOid = testEdits.length > 0
    ? await overlayScopedDelta(gitRepo, baseTree, candidateTree, baseTree, testEdits)
    : baseTree;
  if (treeOid === baseTree) {
    return { rejection: 'no explicitly reported E2E test edits; report the regression test file in `suites` or `outputFiles`' };
  }
  return { treeOid };
}

/** Reject candidates that delete or empty an explicitly reported E2E test path. */
export async function e2eProtectionViolation(
  gitRepo: TreeReader,
  baseTree: string,
  candidateTree: string,
  protection: E2eProtection | undefined,
): Promise<string | undefined> {
  if (!protection || protection.testPaths.length === 0 || baseTree === candidateTree) return undefined;
  const protectedPaths = new Set(protection.testPaths);
  const diffs = (await gitRepo.diffTrees(baseTree, candidateTree)).filter((d) => protectedPaths.has(d.path));
  if (diffs.length === 0) return undefined;
  const deleted = diffs.filter((d) => d.status === 'D').map((d) => d.path);
  const emptied: string[] = [];
  const candidateEntries = await gitRepo.readTreeEntries(candidateTree);
  for (const diff of diffs) {
    if (diff.status !== 'M') continue;
    const entry = candidateEntries.get(diff.path);
    if (!entry || (entry.mode !== '100644' && entry.mode !== '100755')) continue;
    if ((await gitRepo.readBlob(diff.oldOid)).trim() && !(await gitRepo.readBlob(entry.oid)).trim()) {
      emptied.push(diff.path);
    }
  }
  const parts = [
    ...(deleted.length > 0 ? [`deleted ${deleted.join(', ')}`] : []),
    ...(emptied.length > 0 ? [`emptied ${emptied.join(', ')}`] : []),
  ];
  return parts.length > 0 ? `Stage 5 candidate removes preserved E2E regression test(s): ${parts.join('; ')}` : undefined;
}

export function e2eProtectionGuard(
  gitRepo: TreeReader,
  protection: E2eProtection | undefined,
): Stage5CandidateGuard | undefined {
  if (!protection || protection.testPaths.length === 0) return undefined;
  return (baseTree, candidateTree) => e2eProtectionViolation(gitRepo, baseTree, candidateTree, protection);
}

export function e2eEvidenceFinding(evidence: E2eEvidence): GateFinding {
  return {
    id: 'e2e-tester:production-defect',
    severity: 'major',
    category: 'e2e-production-defect',
    ...(evidence.testPaths[0] ? { filePath: evidence.testPaths[0] } : {}),
    message: [evidence.summary, evidence.notes].filter(Boolean).join('\n').slice(0, MAX_STAGE5_REPAIR_DIAG_CHARS),
  };
}

export function e2eEvidenceGate(evidence: E2eEvidence, treeOid: string): GateResult {
  return {
    gateName: E2E_EVIDENCE_GATE_NAME,
    tier: 3,
    passed: false,
    treeOid,
    durationMs: 0,
    findings: [e2eEvidenceFinding(evidence)],
    evidence: { gateKind: 'semantic', status: evidence.status },
  };
}

export function e2eEvidenceSection(evidence: E2eEvidence): string {
  return [
    `The E2E tester reported status="${evidence.status}"; this is not an implicit pass.`,
    `Summary: ${evidence.summary}`,
    ...(evidence.notes ? [`Notes: ${evidence.notes}`] : []),
    `Preserved explicitly reported test paths: ${evidence.testPaths.join(', ') || '(none)'}`,
    ...evidence.suites.map((suite) =>
      `Suite ${suite.name} (${suite.filePath}): ${suite.scenarios.join(', ') || '(no scenarios reported)'}`),
    'Preserve these regression tests. Fix the production defect they expose; do not weaken, delete, or skip the tests.',
  ].join('\n').slice(0, MAX_STAGE5_REPAIR_DIAG_CHARS);
}
