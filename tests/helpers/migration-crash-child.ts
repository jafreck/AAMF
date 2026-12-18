import { join } from 'node:path';
import { AamfRuntime } from '../../src/pipeline/index.js';
import type { FaultInjector } from '../../src/workspace/index.js';
import { createMigrationFixture } from './migration-fixture.js';
import { isNativeMigrationCut } from './migration-crash-cuts.js';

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
if (action === 'resume') {
  if (cut === 'rewind.after-fence') fixture.implement();
  if (cut === 'unit.after-task-wip' || cut === 'unit.after-intent') fixture.audit(3);
  if (cut === 'rewind.after-fence') fixture.audit(3, 2);
  if (cut !== 'stage5.after-verified') fixture.audit(5, cut === 'stage5.before-doc-writer' ? 2 : 1);
  fixture.finalize({ artifacts: cut === 'stage5.before-doc-writer' });
} else {
  fixture.architect();
  if (cut !== 'rewind.after-fence') {
    fixture.implement();
    fixture.audit(3, 2);
  }
  if (cut === 'stage5.after-verified' || cut === 'stage5.before-doc-writer') fixture.audit(5);
  if (cut === 'stage5.before-doc-writer') fixture.finalize({ artifacts: true, beforeDocs: () => pause({}) });
}
const faults: FaultInjector = {
  async afterIntent(event) { if (cut === 'unit.after-intent' && event.kind === 'unit-publish') await pause(event); },
  async afterGitCas(event) {
    if ((cut === 'unit.after-git-cas' && event.kind === 'unit-publish') || (cut === 'adopt.after-git-cas' && event.kind === 'adopt')) await pause(event);
  },
  async afterProjection(event) { if (cut === 'unit.after-projection' && event.kind === 'unit-publish') await pause(event); },
  async afterUnitWip(event) {
    if (cut === 'unit.after-task-wip' && event.state.completedTaskIds.length > 0) await pause({ commitOid: event.commitOid });
  },
  async afterSafePoint(point) {
    if (cut === 'stage5.after-verified' && point.name === 'verified') await pause({ commitOid: point.commitOid });
  },
  async afterFence(event) { if (cut === 'rewind.after-fence' && event.kind === 'rewind') await pause({ opId: event.id }); },
};
const runtime = new AamfRuntime(fixture.spec, {
  backend: fixture.script.backend,
  sandbox: fixture.script.sandbox,
  sourceIndexService: fixture.sourceIndexService,
  enableTargetIndex: false,
  targetLockDir: join(root, 'locks'),
  faultInjector: action === 'interrupt' ? faults : undefined,
});
if (action === 'interrupt') {
  if (cut === 'rewind.after-fence') {
    await runtime.run({ until: 'skeleton' });
    await runtime.resume({ fromSafePoint: 'skeleton', until: 'skeleton' });
  } else if (cut === 'adopt.after-git-cas') {
    await runtime.run({ until: 'unit:core' });
    await runtime.adopt('--- /dev/null\n+++ b/operator-adopted.txt\n@@ -0,0 +1 @@\n+operator approval\n', { safePointName: 'native-adopt' });
  } else {
    await runtime.run();
  }
  throw new Error(`Operation completed before the crash boundary ${cut}`);
}
const result = await runtime.resume();
fixture.script.assertComplete();
send({ type: 'resumed', status: result.status, assurance: result.stage5?.assuranceLevel });
