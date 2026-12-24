import '../../shared/memory-workspace-fs.ts';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { createBackend } from '../../../src/backend.ts';

const plan = {
  architecture: '<architecture>', obligations: [{ id: 'rule', description: 'must hold' }],
  units: [{ id: 'unit', root: '.', contract: 'contract', mode: 'serial', dependsOn: [], spine: [], wiring: {},
    tasks: [{ id: 'task', description: 'task', sources: ['source'], paths: ['target'], dependsOn: [], obligations: ['rule'] }] }],
  finalization: { tests: ['test'], documentation: ['doc'] },
};

it('validates a frozen plan and renders it without opening a run ledger', async () => {
  const path = resolve('plan.json');
  writeFileSync(path, JSON.stringify(plan));
  const backend = createBackend();
  const preview = await backend.previewPlan(path);
  expect(preview).toMatchObject({ mode: 'Plan', executed: false, path, plan });
  expect(await backend.planHtml(path)).toContain('&lt;architecture&gt;');
  expect(await backend.planHtml(path)).toContain('Unexecuted');
  expect(existsSync(resolve('run.db'))).toBe(false);
  writeFileSync(path, JSON.stringify({ ...plan, obligations: [] }));
  await expect(backend.previewPlan(path)).rejects.toThrow();
});
