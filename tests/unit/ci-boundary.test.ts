import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('does not schedule live agent calls in CI', () => {
  const root = join(import.meta.dirname, '../..');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  const liveRunner = /^(?:vitest|node)\s.*(?:vitest\.live\.config\.ts|tests\/live-agent)/;
  const liveScripts = Object.entries(pkg.scripts)
    .filter(([, cmd]) => liveRunner.test(cmd))
    .map(([name]) => name);
  expect(liveScripts.length).toBeGreaterThan(0);

  const workflows = join(root, '.github/workflows');
  for (const file of readdirSync(workflows)) {
    const contents = readFileSync(join(workflows, file), 'utf8');
    expect(contents).not.toMatch(/\bvitest\b.*vitest\.live\.config\.ts/);
    expect(contents).not.toContain('tests/live-agent');
    for (const script of liveScripts) {
      expect(contents).not.toContain(`npm run ${script}`);
    }
  }
  const harness = readFileSync(join(root, 'tests/live-agent/harness.ts'), 'utf8');
  expect(harness).toContain('liveModeBlocked(process.env)');
});
