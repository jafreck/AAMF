import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('does not schedule live agent calls in CI', () => {
  const workflows = join(import.meta.dirname, '../../.github/workflows');
  for (const file of readdirSync(workflows)) {
    const contents = readFileSync(join(workflows, file), 'utf8');
    expect(contents).not.toContain('test:testbed:live');
    expect(contents).not.toContain('test:live-agent');
    expect(contents).not.toContain('tests/live-agent');
    expect(contents).not.toContain('testbed/live.ts');
  }
  const harness = readFileSync(join(import.meta.dirname, '../live-agent/harness.ts'), 'utf8');
  expect(harness).toContain('liveModeBlocked(process.env)');
});
