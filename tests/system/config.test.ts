import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.ts';

describe('config filesystem resolution', () => {
  it('rejects broken symlinks instead of masking them as missing paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'aamf-cfg-symlink-'));
    try {
      const broken = join(root, 'broken-source');
      symlinkSync(join(root, 'does-not-exist'), broken);
      expect(() => parseConfig({
        name: 'demo',
        source: { path: broken, languages: ['python'] },
        target: { path: join(root, 'out'), language: 'typescript' },
      }, root)).toThrow(/ENOENT/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
