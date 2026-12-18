import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { RESOLVER_PROFILES } from '../../src/agents/role-schemas.js';
import { AamfRuntime } from '../../src/pipeline/index.js';
import type { FaultInjector } from '../../src/workspace/index.js';
import { createMigrationFixture } from './migration-fixture.js';
import { isNativeMigrationCut } from './migration-crash-cuts.js';
import { processResult } from './scripted-migration-io.js';
import { makeSourceParityFixtureAudit } from './source-parity-fixtures.js';

const [, , root, cut, action] = process.argv;
if (!root || !isNativeMigrationCut(cut) || (action !== 'resume' && action !== 'interrupt')) {
  throw new Error('Expected fixture root, named cut, and crash/resume operation');
}
const send = process.send?.bind(process);
if (!send) throw new Error('Expected parent IPC');

const pause = async (event: { opId?: string; commitOid?: string }) => {
  await new Promise<never>((_resolve, reject) => {
    process.once('disconnect', () => reject(new Error('Crash test parent disconnected before sending SIGKILL')));
    send({ type: 'cut', cut, ...event });
  });
};
const fixture = await createMigrationFixture(root, 'typescript', action === 'interrupt');
const finalRoleRepair = cut === 'stage5.final-role-repair.after-commit';
const acceptance = cut === 'stage5.before-acceptance' || cut === 'stage5.after-acceptance';
const repairStage = cut === 'stage4.serial-repair.after-commit' ? 4 : cut === 'stage5.cold-repair.after-commit' || finalRoleRepair ? 5 : undefined;
const repairScope = repairStage === 4 ? 'stage4-oracle-cold-' : finalRoleRepair ? 'stage5-final-doc-writer-cold-' : 'stage5-verified-cold-';
if (action === 'resume') {
  if (cut === 'rewind.after-fence') fixture.implement();
  if (cut === 'unit.after-task-wip' || cut === 'unit.before-commit') fixture.audit(3);
  if (cut === 'rewind.after-fence') fixture.audit(3);
  if (cut === 'stage4.serial-repair.after-commit') {
    fixture.audit(5, 1, { scope: 'verified:discovery:p1:r1:workspace:0' });
    fixture.script.agent('auditor', { stage: 5, scope: 'verified:obligation-verdict:p1:r1:workspace:0' }, async ({ request, exec }) => {
      const expected = `${fixture.output(1)}// REPAIR_READY\n`;
      if (await readFile(join(exec.cwd, fixture.targetFile), 'utf8') !== expected) {
        throw new Error('Stage 5 parity audit must inspect the recovered Stage 4 repair');
      }
      const output = await makeSourceParityFixtureAudit(
        request.prompt.combinedPrompt, exec.readableRoots,
        (path, patches) => {
          if (path !== fixture.targetFile || !patches[0]?.includes('\n+// REPAIR_READY\n')) {
            throw new Error('Stage 5 parity audit did not get the scoped Stage 4 repair patch');
          }
          return 'The repair adds a comment without changing the source increment behavior.';
        },
      );
      if (output?.verdicts?.length !== 1) throw new Error('Expected exactly one Stage 4 source-parity verdict');
      return { output };
    });
  } else if (cut !== 'stage5.after-verified' && !acceptance) {
    fixture.audit(5);
  }
  if (!finalRoleRepair && !acceptance) fixture.finalize({ artifacts: cut === 'stage5.before-doc-writer', docsOnly: cut === 'stage5.before-doc-writer' });
} else {
  fixture.architect();
  if (cut !== 'rewind.after-fence') {
    fixture.implement();
    fixture.audit(3);
  }
  if (cut === 'stage5.after-verified' || cut === 'stage5.before-doc-writer' || repairStage === 5) fixture.audit(5);
  if (repairStage) {
    const profile = repairStage === 4 ? 'workspace' : 'wave';
    fixture.script.agent('resolver', { stage: repairStage, attempt: 1 }, ({ request }) => {
      if (request.prompt.resolverProfile !== profile) {
        throw new Error(`Expected ${profile} resolver for ${cut}, got ${request.prompt.resolverProfile}`);
      }
      if (repairStage === 5 && !request.prompt.combinedPrompt.includes('### Cold Verification Repair')) {
        throw new Error(`Expected cold verification repair context for ${cut}`);
      }
      return {
        output: RESOLVER_PROFILES[profile].schema.parse({ status: 'completed', summary: 'Restore workspace build' }),
        edits: [{ path: fixture.targetFile, content: `${fixture.output(1)}// REPAIR_READY\n` }],
      };
    });
  }
  if (cut === 'stage5.before-doc-writer') fixture.finalize({ artifacts: true, beforeDocs: () => pause({}) });
  if (acceptance) fixture.audit(5, 2);
  if (finalRoleRepair || acceptance) fixture.finalize({ artifacts: true });
}
const faults: FaultInjector = {
  async beforeCommit(event) {
    if (cut === 'stage5.before-acceptance' && event.opId.startsWith('stage5:accept:')) await pause(event);
    if ((cut === 'unit.before-commit' && event.kind === 'unit-publish') || (cut === 'adopt.before-commit' && event.kind === 'adopt')) await pause(event);
  },
  async afterProjection(event) {
    if (cut === 'unit.after-projection' && event.kind === 'unit-publish') await pause(event);
    if (repairStage && event.kind === 'repair' && event.opId.startsWith(`remediation:stage${repairStage}-batch-`)) await pause(event);
  },
  async afterUnitWip(event) {
    if (cut === 'unit.after-task-wip' && event.work.some(item => item.kind === 'task')) await pause({ commitOid: event.commitOid });
  },
  async afterSafePoint(point) {
    if (cut === 'stage5.after-acceptance' && point.name === 'final') await pause({ commitOid: point.commitOid });
    if (cut === 'stage5.after-verified' && point.name === 'verified') await pause({ commitOid: point.commitOid });
  },
  async afterFence(event) { if (cut === 'rewind.after-fence' && event.kind === 'rewind') await pause({ opId: event.id }); },
};
const runtime = new AamfRuntime(fixture.spec, {
  backend: fixture.script.backend,
  sandbox: {
    ...fixture.script.sandbox,
    async exec(request) {
      if (repairStage && request.command === 'fixture-build' && request.cwd.includes(repairScope)) {
        const content = await readFile(join(request.cwd, fixture.targetFile), 'utf8');
        if (!content.includes('// REPAIR_READY')) return processResult(`${fixture.targetFile}: repair marker missing`, 1);
      }
      return fixture.script.sandbox.exec(request);
    },
  },
  sourceIndexService: fixture.sourceIndexService,
  targetLockDir: join(root, 'locks'),
  faultInjector: action === 'interrupt' ? faults : undefined,
});
if (action === 'interrupt') {
  if (cut === 'rewind.after-fence') {
    await runtime.run({ until: 'skeleton' });
    await runtime.resume({ fromSafePoint: 'skeleton', until: 'skeleton' });
  } else if (cut === 'adopt.before-commit') {
    await runtime.run({ until: 'unit:core' });
    await runtime.adopt('--- /dev/null\n+++ b/operator-adopted.txt\n@@ -0,0 +1 @@\n+operator approval\n', { safePointName: 'native-adopt' });
  } else if (repairStage === 5 && !finalRoleRepair) {
    await runtime.run({ until: 'oracle' });
    // Rewind increments the generation, so Stage 4's cold proof cannot cover Stage 5.
    await runtime.resume({ fromSafePoint: 'oracle' });
  } else {
    await runtime.run();
  }
  throw new Error(`Operation completed before the crash boundary ${cut}`);
}
const result = await runtime.resume();
fixture.script.assertComplete();
send({ type: 'resumed', status: result.status, assurance: result.stage5?.assuranceLevel });
