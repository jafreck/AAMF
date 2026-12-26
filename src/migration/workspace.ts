import type { Plan, Revision } from '../contracts.ts';
import { isTestPath } from '../languages/index.ts';
import {
  activePlan,
  checkpoint,
  hasCheckpoint,
  latestCheckpoint,
  recordCheckpoint,
} from '../state/checkpoints.ts';
import {
  completeStep,
  failStep,
  listDeferredFindings,
  listOpenFindings,
  startStep,
} from '../state/execution.ts';
import { launchStageAgent, type RetryPrevious } from './invocation.ts';
import { pathsOverlap } from './locks.ts';
import { runParityCycle, runVerifyCycle } from './repair.ts';
import type { Services } from './services.ts';

function requiredActivePlan(s: Services): Plan {
  const active = activePlan(s.writer.db, s.writer.generation);
  if (!active) throw new Error('Missing active plan');
  return active.plan;
}

export async function verifyWorkspace(s: Services, signal: AbortSignal): Promise<void> {
  const { db } = s.writer;
  const gen = s.writer.generation;
  if (hasCheckpoint(db, 'oracle', gen)) return;

  const plan = requiredActivePlan(s);
  const headCp = latestCheckpoint(db, gen);
  if (!headCp) throw new Error('Workspace verification requires completed Stage 3 units');
  const baseRev: Revision = { commit: headCp.commit, tree: headCp.tree };

  const workspaceResult = await runVerifyCycle(
    s,
    {
      stage: 4,
      scope: 'workspace',
      name: 'oracle:workspace',
      base: baseRev,
      subject: baseRev,
      plan,
      units: plan.units,
      maxRounds: s.spec.verification.maxWorkspaceVerifyRounds,
      maxParallelRepairs: s.spec.verification.maxParallelRepairs,
    },
    signal,
  );

  if (!workspaceResult.passed) {
    throw new Error(`Workspace verification failed (${workspaceResult.openFindings.length} open findings)`);
  }
  recordCheckpoint(s.writer, {
    name: 'oracle',
    stage: 4,
    revision: workspaceResult.revision,
    parent: headCp.id,
  });
}

async function selectStage5ParityScope(
  s: Services,
  plan: Plan,
  oracleRev: Revision,
): Promise<{ files: string[]; obligations: string[] }> {
  const { db } = s.writer;
  const gen = s.writer.generation;
  const entries = await s.git.entries(oracleRev);
  const allFiles = [...entries.keys()].sort();
  const focusFiles = new Set<string>();

  for (const file of allFiles) {
    if (!plan.units.some(u => pathsOverlap(u.root, file))) {
      focusFiles.add(file);
    }
  }

  for (const unit of plan.units) {
    const unitCp = checkpoint(db, `unit:${unit.id}`, gen);
    if (!unitCp || unitCp.tree === oracleRev.tree) continue;
    const changed = await s.git.changed({ commit: unitCp.commit, tree: unitCp.tree }, oracleRev);
    for (const file of changed) {
      if (pathsOverlap(unit.root, file)) focusFiles.add(file);
    }
  }

  const deferred = listDeferredFindings(db, 5, gen);
  const open = listOpenFindings(db, { generation: gen });
  const focusObligations = new Set<string>();

  for (const finding of [...deferred, ...open]) {
    for (const file of finding.paths) focusFiles.add(file);
    for (const ob of finding.obligations) focusObligations.add(ob);
  }

  const unitOwnedObligations = new Set(plan.units.flatMap(u => u.tasks.flatMap(t => t.obligations)));
  for (const ob of plan.obligations) {
    if (!unitOwnedObligations.has(ob.id)) focusObligations.add(ob.id);
  }

  for (const retired of plan.retiredSources ?? []) {
    const mapped = plan.fileMappings?.[retired.path];
    if (mapped && entries.has(mapped)) focusFiles.add(mapped);
  }

  const files = focusFiles.size ? [...focusFiles].sort() : allFiles;
  const obligations = focusObligations.size
    ? [...focusObligations].sort()
    : plan.obligations.map(o => o.id).sort();
  return { files, obligations };
}

export async function verifyParity(s: Services, signal: AbortSignal): Promise<void> {
  const { db } = s.writer;
  const gen = s.writer.generation;
  if (hasCheckpoint(db, 'verified', gen)) return;

  const plan = requiredActivePlan(s);
  const oracleCp = checkpoint(db, 'oracle', gen);
  if (!oracleCp) throw new Error('Workspace parity requires a passing oracle checkpoint');
  const oracleRev: Revision = { commit: oracleCp.commit, tree: oracleCp.tree };

  const { files, obligations } = await selectStage5ParityScope(s, plan, oracleRev);
  const parityResult = await runParityCycle(
    s,
    {
      stage: 5,
      scope: 'workspace',
      name: 'verified',
      base: oracleRev,
      subject: oracleRev,
      plan,
      files,
      obligations,
      maxRounds: s.spec.verification.maxWorkspaceParityRounds,
      maxParallelRepairs: s.spec.verification.maxParallelRepairs,
      maxVerifyRepairs: s.spec.verification.maxWorkspaceVerifyRounds,
      verifyScope: 'workspace',
    },
    signal,
  );

  if (!parityResult.passed) {
    throw new Error(`Workspace parity failed (${parityResult.openFindings.length} open findings)`);
  }
  recordCheckpoint(s.writer, {
    name: 'verified',
    stage: 5,
    revision: parityResult.revision,
    parent: oracleCp.id,
  });
}

export async function finalize(s: Services, signal: AbortSignal): Promise<void> {
  const { db } = s.writer;
  const gen = s.writer.generation;
  if (hasCheckpoint(db, 'final', gen)) return;

  const plan = requiredActivePlan(s);
  const verifiedCp = checkpoint(db, 'verified', gen);
  if (!verifiedCp) throw new Error('Finalization requires verified checkpoint');
  const verifiedRev: Revision = { commit: verifiedCp.commit, tree: verifiedCp.tree };

  const { tests } = plan.finalization;
  if (tests.some(file => !isTestPath(s.spec, file))) {
    throw new Error('E2E paths must be pack-declared test files');
  }

  const maxAttempts = 1 + s.spec.verification.maxFinalRetries;
  let current = verifiedRev;
  let e2eDone = false;
  let previousTest: RetryPrevious | undefined;
  let lastTestError: string | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    signal.throwIfAborted();
    const testStep = startStep(s.writer, {
      stage: 5,
      kind: 'finalize-test',
      name: 'final:test',
      base: current,
    });
    let hasFindings = false;
    try {
      const files = await s.git.entries(current);
      const outcome = await s.git.checkout(current, async cwd => {
        const { output } = await launchStageAgent(s, {
          step: testStep,
          role: 'finalizer',
          target: current,
          cwd,
          signal,
          scope: tests,
          ownedPaths: tests,
          previous: previousTest,
          brief: {
            design: plan,
            job: 'test',
            contextScope: { kind: 'workspace' },
            selection: { paths: tests, obligations: [] },
            finalization: { files },
          },
        });
        const captured = await s.git.snapshot(cwd, current, tests, 'final:test');
        await s.git.pin(captured);
        return { output, revision: captured };
      });

      current = outcome.revision;
      if (outcome.output.status === 'pass' && !outcome.output.findings.length) {
        completeStep(s.writer, testStep.id, { result: current, summary: outcome.output.summary });
        e2eDone = true;
        break;
      }

      hasFindings = outcome.output.findings.length > 0;
      lastTestError = outcome.output.summary || 'E2E finalization reported failures';
      failStep(s.writer, testStep.id, lastTestError, { result: current });
      previousTest = {
        error: lastTestError,
        summary: outcome.output.summary,
        findings: hasFindings ? outcome.output.findings : undefined,
      };
    } catch (error) {
      failStep(s.writer, testStep.id, String(error), { result: current });
      throw error;
    }

    if (hasFindings) {
      const repaired = await runVerifyCycle(
        s,
        {
          stage: 5,
          scope: 'workspace',
          name: `final:repair:${attempt + 1}`,
          base: verifiedRev,
          subject: current,
          plan,
          units: plan.units,
          maxRounds: s.spec.verification.maxWorkspaceVerifyRounds,
          maxParallelRepairs: s.spec.verification.maxParallelRepairs,
        },
        signal,
      );
      current = repaired.revision;
      if (repaired.passed) {
        e2eDone = true;
        break;
      }
    }
  }
  if (!e2eDone) throw new Error(`Finalization E2E tests failed: ${lastTestError ?? 'no attempts'}`);

  const finalEntries = await s.git.entries(current);
  const missing = tests.filter(file => !finalEntries.has(file));
  if (missing.length) {
    throw new Error(`Finalization is missing planned files: ${missing.sort().join(', ')}`);
  }

  const verifyResult = await runVerifyCycle(
    s,
    {
      stage: 5,
      scope: 'workspace',
      name: 'final:verify',
      base: verifiedRev,
      subject: current,
      plan,
      units: plan.units,
      maxRounds: s.spec.verification.maxWorkspaceVerifyRounds,
      maxParallelRepairs: s.spec.verification.maxParallelRepairs,
    },
    signal,
  );
  if (!verifyResult.passed) {
    throw new Error(`Final verification failed (${verifyResult.openFindings.length} open findings)`);
  }

  const parityResult = await runParityCycle(
    s,
    {
      stage: 5,
      scope: 'workspace',
      name: 'final:parity',
      base: verifiedRev,
      subject: verifyResult.revision,
      plan,
      files: [...new Set([...tests, ...(await s.git.changed(verifiedRev, verifyResult.revision))])].sort(),
      maxRounds: s.spec.verification.maxWorkspaceParityRounds,
      maxParallelRepairs: s.spec.verification.maxParallelRepairs,
      maxVerifyRepairs: s.spec.verification.maxWorkspaceVerifyRounds,
      verifyScope: 'workspace',
    },
    signal,
  );
  if (!parityResult.passed) {
    throw new Error(`Final parity failed (${parityResult.openFindings.length} open findings)`);
  }

  recordCheckpoint(s.writer, {
    name: 'final',
    stage: 5,
    revision: parityResult.revision,
    parent: verifiedCp.id,
  });
}
