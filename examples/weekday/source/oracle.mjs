import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const offsets = [-365, -8, -7, -1, 0, 1, 6, 7, 8, 365];

try {
  const baseline = join(process.env.AAMF_ORACLE_DIR, 'weekdays.json');
  const mode = process.argv[2];
  if (mode === 'capture') {
    const { weekday } = await import('./weekday.ts');
    writeFileSync(baseline, JSON.stringify(offsets.map(n => weekday(n))));
  } else if (mode === 'verify') {
    const expected = JSON.parse(readFileSync(baseline, 'utf8'));
    if (!Array.isArray(expected) || expected.length !== offsets.length) throw new Error('Invalid baseline');
    const entry = resolve(process.argv[3] ?? process.cwd(), 'src/index.js');
    const { weekday } = await import(pathToFileURL(entry));
    const mismatch = offsets.find((n, i) => weekday(n) !== expected[i]);
    if (mismatch !== undefined) {
      const finding = {
        id: 'weekday-offset', severity: 'major', category: 'behavior',
        message: `weekday(${mismatch}) differs from the source`, repairPaths: ['src/index.js']
      };
      console.log('AAMF_ORACLE_FINDINGS_V1 ' + JSON.stringify({ findings: [finding] }));
      process.exitCode = 1;
    }
  } else {
    throw new Error('Expected capture or verify [target-directory]');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
