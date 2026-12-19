import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { binary } from './fixture.ts';

// Keep the qualification vectors independent of the candidate, generated tests and configured oracle.
export function checkExport(cwd: string) {
  const output = execFileSync(process.execPath, [
    '--permission', `--allow-fs-read=${cwd}`, '--input-type=module', '-e',
    "import {twice} from './src/index.js'; console.log(JSON.stringify([-7,-0.5,0,1,13,65537].map(twice)))",
  ], { cwd, env: {}, encoding: 'utf8', stdio: 'pipe', timeout: 5000 });
  assert.deepEqual(JSON.parse(output), [-14, -1, 0, 2, 26, 131074], 'External behavior mismatch');
  assert.deepEqual(readFileSync(join(cwd, 'data/fixture.bin')), binary, 'Binary asset changed');
}
