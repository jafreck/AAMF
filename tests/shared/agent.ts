import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import type { Accounting, Assignment, Environment } from '../../src/contracts.ts';
import { schema, type Spec } from '../../src/spec.ts';

export const work: Assignment = {
  role: 'implementer', workId: 'port/parser', attempt: 1, source: 'source-id', plan: 'plan-id',
  target: 'tree-id', scope: ['lib'], obligations: ['roundtrip'], contract: 'parse',
  architecture: 'library', instructions: 'translate', context: '例\n', findings: [],
};
export const pass = { status: 'pass', summary: 'ported', outputFiles: ['lib/main.rs'] };
export let env: Environment;
export let spec: Spec;
export let root: string;
export const accounting = {
  start: vi.fn<Accounting['start']>((_prefix, _model, _prompt, _metadata, id) => id ?? randomUUID()),
  finish: vi.fn<Accounting['finish']>(),
};

beforeEach(() => {
  vi.clearAllMocks();
  root = resolve(`.fixture-${randomUUID()}`);
  env = { sourceRoot: join(root, 'src'), cwd: join(root, 'checkout'), signal: new AbortController().signal };
  for (const dir of [env.cwd, env.sourceRoot]) mkdirSync(dir, { recursive: true });
  spec = schema.parse({
    projectName: 'Example', source: { path: env.sourceRoot, language: 'c' },
    target: { outputPath: join(root, 'operator'), language: 'rust' }, pipeline: { stateDir: join(root, 'state') },
    agents: { runtime: 'replay', replayDir: join(root, 'replay') },
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  actual.rmSync(root, { recursive: true, force: true });
});
