import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { onTestFinished } from 'vitest';
import type { Verification } from '../../src/contracts.ts';
import { schema } from '../../src/spec.ts';
import { createVerify } from '../../src/verification/index.ts';

export async function fixture() {
  const dir = await mkdtemp(resolve('.verify-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'target');
  const sourceRoot = join(dir, 'source');
  await mkdir(sourceRoot);
  await writeFile(join(sourceRoot, 'input'), Buffer.from([0, 255, 1]));
  async function put(path: string, text: string) {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), text);
  }
  await put('src/index.js', 'export const answer = 42;');
  await put('index.test.js', `import { test } from 'node:test';
    import { strictEqual } from 'node:assert';
    import { answer } from './src/index.js';
    test('the answer', () => strictEqual(answer, 42));`);
  const spec = schema.parse({
    projectName: 'verify',
    source: { path: sourceRoot, language: 'c' },
    target: { outputPath: cwd, language: 'js' },
    pipeline: { stateDir: join(dir, 'state'), confinement: { enabled: process.platform === 'darwin' } },
  });
  const controller = new AbortController();
  const env = { cwd, sourceRoot, signal: controller.signal };
  const verify = (scope: Verification['scope'] = 'workspace', options?: Partial<Verification>) =>
    createVerify(spec)({ ...env, scope, ...options });
  return { spec, put, verify, env, controller };
}
