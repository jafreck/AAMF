import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const offsets = [-365, -8, -7, -1, 0, 1, 6, 7, 8, 365];

try {
  const mode = process.argv[2];
  if (mode === 'verify') {
    const { weekday: sourceWeekday } = await import('./weekday.ts');
    const expected = offsets.map(n => sourceWeekday(n));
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
    throw new Error('Expected verify [target-directory]');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
