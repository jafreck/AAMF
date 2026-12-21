import '../helpers/migration.ts';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { result } from '../../src/contracts.ts';
import { scriptCommands } from '../helpers/sandbox.ts';
import * as knowledge from '../../src/knowledge/index.ts';
import { source } from '../helpers/knowledge.ts';
import { validate } from '../../src/knowledge/plan.ts';
import { database, migrate } from '../../src/run.ts';
import { accepted } from '../../src/state/identity.ts';
import { open } from '../../src/state/schema.ts';
import { schema } from '../../src/spec.ts';

it('feeds plan validation failures back into the same architect attempt', async () => {
  const dir = resolve(`plan-validation-${randomUUID()}`);
  const spec = schema.parse({
    projectName: 'plan-validation', source: { path: `${dir}/source`, language: 'js' },
    target: { language: 'js', outputPath: `${dir}/target` },
    pipeline: { stateDir: `${dir}/state` },
  });
  spec.agents.runtime = 'claude-code';
  spec.pipeline.confinement.enabled = false;
  const snapshot = { ...source, root: spec.source.path, files: ['api.js'] };
  vi.spyOn(knowledge, 'validatePlan').mockImplementation((spec, input, plan) => validate(spec, input, plan, {
    lines: new Map([['api.js', 1]]), declarations: new Map(), edges: [],
  }));
  const plan = (sourcePath: string) => result.parse({
    status: 'pass', summary: 'port', plan: {
      architecture: 'library', finalization: { tests: ['value.test.js'], documentation: ['README.md'] },
      obligations: [{ id: 'value', description: 'same result' }],
      units: [{ id: 'math', mode: 'serial', root: '.', contract: 'math', tasks: [{
        id: 'compute', paths: ['src/index.js'], sources: [sourcePath],
        description: 'compute', obligations: ['value'],
      }] }],
    },
  });
  let calls = 0;
  const prompts: string[] = [];
  const commands = scriptCommands(async request => {
    const output = plan(calls++ === 0 ? 'wrong.js' : 'api.js');
    prompts.push(request.args?.[request.args.indexOf('-p') + 1] ?? '');
    return { stdout: JSON.stringify({ result: JSON.stringify(output), usage: { input_tokens: 1, output_tokens: 1 } }) };
  });
  const signal = new AbortController().signal;
  try {
    await migrate(spec, 'run', 'init', signal, { index: async () => snapshot });
    await migrate(spec, 'resume', 'plan', signal, { index: async () => snapshot });
  } finally {
    commands.mockRestore();
  }

  expect(calls).toBe(2);
  expect(prompts[1]).toContain('wrong.js');
  using db = open(database(spec), true);
  expect(accepted(db, 'plan')).toBeDefined();
  const attempts = db.prepare(`SELECT count(*) AS n FROM attempts a JOIN work w ON w.id=a.work
    WHERE w.name='plan'`).get() as { n: number };
  expect(attempts.n).toBe(1);
});
