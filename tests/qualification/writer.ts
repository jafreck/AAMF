import { join } from 'node:path';
import { schema } from '../../src/spec.ts';
import { assignmentBinding } from '../../src/state/assignment.ts';
import { assign } from '../../src/state/dispatch.ts';
import { claim, finish, open } from '../../src/state/schema.ts';
import { begin } from '../../src/state/work.ts';
import { lock } from '../../src/workspace/index.ts';

const [root, action] = process.argv.slice(2);
const spec = schema.parse({
  projectName: 'native', source: { language: 'ts', path: join(root, 'source') },
  target: { language: 'js', outputPath: join(root, 'target') },
  pipeline: { stateDir: join(root, 'state') },
});
const release = await lock(spec);
try {
  using db = open(join(root, 'state', 'run.db'));
  const writer = claim(db, {});
  if (action === 'recover') {
    finish(writer, 'paused');
  } else {
    const work = begin(writer, {
      name: 'plan', stage: 1, policy: 'plan', stream: 'head', scope: [], dependencies: [],
    });
    const { accounting } = assign(writer, work, {
      role: 'architect', attempt: 1, ...assignmentBinding(db, work, 'tree'), source: 'fixture', target: 'tree',
      scope: [], obligations: [], contract: 'aamf/1', architecture: '', instructions: '', context: '', findings: [],
    });
    const invocation = accounting.start('prefix', 'model', 'prompt');
    if (action === 'settled') accounting.finish(invocation, { input: 12, output: 3 });
    // Keep a write transaction open across the barrier. It must never survive SIGKILL.
    db.exec("BEGIN IMMEDIATE; UPDATE sessions SET outcome='completed'");
    process.send!('writing');
    await new Promise<void>(resolve => process.once('disconnect', resolve));
  }
} finally {
  await release();
}
