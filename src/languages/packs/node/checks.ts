import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { z } from 'zod';

export function oxlintReadableRoots(): string[] {
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve('oxlint/package.json');
  const oxlintDir = dirname(pkgPath);
  const scopeDir = join(dirname(oxlintDir), '@oxlint');
  return [oxlintDir, ...(existsSync(scopeDir) ? [scopeDir] : [])];
}

const oxlintPackage = z.object({
  bin: z.object({ oxlint: z.string().min(1) }),
});

export function oxlintBinPath(): string {
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve('oxlint/package.json');
  const pkg = oxlintPackage.parse(require('oxlint/package.json'));
  return join(dirname(pkgPath), pkg.bin.oxlint);
}
