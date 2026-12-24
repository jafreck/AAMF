import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { validateCitationLines } from '../../../src/verification/citations.ts';
import { ResponseCorrection } from '../../../src/contracts.ts';

it('accepts citations inside a checked file and rejects lines beyond EOF or missing files', async () => {
  const root = await mkdtemp(resolve('.citations-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'a.js'), 'one\ntwo\n');
  const citation = (line?: number) => ({ citations: [{ id: 'behavior', path: 'a.js', reason: 'checked', ...(line === undefined ? {} : { line }) }] });
  await expect(validateCitationLines(root, citation())).resolves.toBeUndefined();
  await expect(validateCitationLines(root, citation(2))).resolves.toBeUndefined();
  await expect(validateCitationLines(root, citation(3))).rejects.toThrow(ResponseCorrection);
  await expect(validateCitationLines(root, { citations: [{ id: 'behavior', path: 'missing.js', line: 1, reason: 'checked' }] }))
    .rejects.toThrow(/missing file/);
});
