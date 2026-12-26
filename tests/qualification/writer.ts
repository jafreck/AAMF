import { join } from 'node:path';
import { schema } from '../../src/spec.ts';
import { createAccounting, startStep } from '../../src/state/execution.ts';
import { claim, finish, open } from '../../src/state/schema.ts';
import { lock } from '../../src/workspace/index.ts';

const [root, action] = process.argv.slice(2);
const spec = schema.parse({
  projectName: 'native',
  source: { language: 'ts', path: join(root, 'source') },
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
    const step = startStep(writer, { stage: 1, kind: 'plan', name: 'plan' });
    const accounting = createAccounting(writer, step.id, { role: 'planner', job: 'proposal', target: 'tree' });
    const invocation = accounting.start('prefix', 'model', 'prompt');
    if (action === 'settled') accounting.finish(invocation, { input: 12, output: 3 });
    db.exec("BEGIN IMMEDIATE; UPDATE sessions SET outcome='completed'");
    process.send!('writing');
    await new Promise<void>(resolve => process.once('disconnect', resolve));
  }
} finally {
  await release();
}
