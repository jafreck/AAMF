import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const release = await readFile(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8');

describe('Release workflow contracts', () => {
  it('releases version tags, not branches or pull requests', () => {
    expect(release).toMatch(/push:\s*\n\s*tags:\s*\n\s*-\s*['"]?v\*/);
    expect(release).not.toContain('pull_request:');
    expect(release).not.toContain('branches:');
  });

  it('type-checks and runs the full test suite before packaging or publishing', () => {
    const commands = [
      'npm run typecheck', 'npx playwright install', 'run: npm test', 'run: npx tsc',
      'tar -czf aamf-dist.tar.gz dist', 'createRelease', 'uploadReleaseAsset',
    ];
    let previous = -1;
    for (const command of commands) {
      const position = release.indexOf(command);
      expect(position, command).toBeGreaterThan(previous);
      previous = position;
    }
    expect(release).not.toContain('continue-on-error: true');
  });

  it('uses the Node.js major from .nvmrc', async () => {
    const major = (await readFile(new URL('../../.nvmrc', import.meta.url), 'utf8')).trim();
    expect(/node-version:\s*(\d+)\.x\b/.exec(release)?.[1]).toBe(major);
  });

  it('publishes the tested dist archive with release notes on the pushed tag', () => {
    expect(release).toContain('contents: write');
    expect(release).toContain('tag_name:');
    expect(release).toContain('ref_name');
    expect(release).toContain('generate_release_notes: true');
    expect(release).toContain("name: 'aamf-dist.tar.gz'");
  });
});
