import { join } from 'node:path';
import { AamfRuntime } from '../../src/pipeline/index.js';
import { createMigrationFixture } from './migration-fixture.js';

const [, , root, operation] = process.argv;
if (!root || !operation || !['after-git-cas', 'after-projection', 'resume'].includes(operation)) {
  throw new Error('Expected fixture root and crash/resume operation');
}
const send = process.send?.bind(process);
if (!send) throw new Error('Expected parent IPC');

const fixture = await createMigrationFixture(root, 'typescript', operation !== 'resume');
if (operation === 'resume') {
  fixture.audit(5);
  fixture.finalize();
} else {
  fixture.architect();
  fixture.implement();
  fixture.audit(3, 2);
}
const pause = async (event: { kind: string; opId: string; commitOid: string }) => {
  if (event.kind !== 'unit-publish') return;
  await new Promise<never>((_resolve, reject) => {
    process.once('disconnect', () => reject(new Error('Crash test parent disconnected before sending SIGKILL')));
    send({ type: 'cut', ...event });
  });
};
const runtime = new AamfRuntime(fixture.spec, {
  backend: fixture.script.backend,
  sandbox: fixture.script.sandbox,
  sourceIndexService: fixture.sourceIndexService,
  enableTargetIndex: false,
  targetLockDir: join(root, 'locks'),
  faultInjector: operation === 'after-git-cas' ? { afterGitCas: pause }
    : operation === 'after-projection' ? { afterProjection: pause } : undefined,
});
if (operation !== 'resume') {
  await runtime.run();
  throw new Error('Run completed before the requested crash boundary');
}
const result = await runtime.resume();
fixture.script.assertComplete();
send({ type: 'resumed', status: result.status, assurance: result.stage5?.assuranceLevel });
