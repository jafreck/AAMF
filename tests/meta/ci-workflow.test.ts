import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const ci = await readFile(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');

describe('CI workflow contracts', () => {
  it('validates pushes and pull requests targeting main', () => {
    expect(ci).toMatch(/push:\s*\n\s*branches:\s*\[main\]/);
    expect(ci).toMatch(/pull_request:\s*\n\s*branches:\s*\[main\]/);
  });

  it('checks all TypeScript projects and builds the CLI before running the full suite with coverage', () => {
    const suite = ci.indexOf('npx vitest run --coverage');
    expect(suite).toBeGreaterThan(-1);
    const beforeSuite = ci.slice(0, suite);
    for (const command of [
      'npm run typecheck:prod',
      'npm run typecheck:visualizer',
      'npm run typecheck:test',
      'npm run build && node dist/index.js --help',
      'npx playwright install',
    ]) {
      expect(beforeSuite).toContain(command);
    }
    expect(ci).not.toContain('AAMF_E2E');
  });
});

it('aligns CI, Node types, and the declared Node engine with .nvmrc', async () => {
  const pkg: { engines: { node: string }; devDependencies: Record<string, string> } =
    JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  const major = (await readFile(new URL('../../.nvmrc', import.meta.url), 'utf8')).trim();
  expect(ci).toContain(`node-version: [${major}.x]`);
  expect(/^>=(\d+)\./.exec(pkg.engines.node)?.[1]).toBe(major);
  expect(/^\^?(\d+)\./.exec(pkg.devDependencies['@types/node'] ?? '')?.[1]).toBe(major);
});
