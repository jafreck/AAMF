import { fixture } from '../helpers/verification.ts';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { result, type Dispatch } from '../../src/contracts.ts';
import { verificationProfile } from '../../src/spec.ts';

it('requires a provisional unit verdict and exact cold oracle proof before recording both settlements', async () => {
  const { database, migrate } = await import('../../src/run.ts');
  const { open } = await import('../../src/state/schema.ts');
  const { spec, env } = await fixture();
  spec.target.outputPath = join(dirname(env.cwd), 'integrated');
  spec.target.commands.unitBoundaryCheck = 'test "{unit}" != api || grep -q answer "$AAMF_UNIT_PATH/export.js"';
  spec.target.commands.lint = 'test "{unit}" = "$AAMF_UNIT_ID"';
  const sources = ['expected.c', 'api.c'];
  for (const file of sources) await writeFile(join(env.sourceRoot, file), '42');
  const compare = `node --input-type=module -e 'import { answer } from "./api/export.js";
    import { readFileSync } from "node:fs";
    if (answer !== Number(readFileSync(process.env.AAMF_ORACLE_DIR + "/value"))) process.exit(1)'`;
  spec.oracle = {
    captureCommand: 'cp expected.c "$AAMF_ORACLE_DIR/value"', verifyCommand: compare, sliceCommands: { api: compare },
  };
  let omit = true;
  const dispatch: Dispatch = async (a, { cwd }) => {
    const success = { status: 'pass', summary: 'reviewed' };
    if (a.role === 'architect') return result.parse({
      ...success, plan: {
        architecture: 'library', finalization: { tests: ['e2e.test.js'], documentation: ['README.md'] },
        obligations: [{ id: 'value', description: 'same value' }, { id: 'surface', description: 'package' }],
        units: [{ id: 'math', root: 'src', contract: 'answer', mode: 'serial', tasks: [
          { id: 'port', paths: ['src/index.js', 'src/index.test.js'], sources: ['expected.c'],
            description: 'implement', obligations: ['value'] },
        ] }, { id: 'api', root: 'api', publicBoundary: true, contract: 're-export', mode: 'serial', dependsOn: ['math'], tasks: [
          { id: 'expose', paths: ['api/export.js'], sources: ['api.c'], description: 'expose', obligations: ['surface'] },
        ] }],
      },
    });
    if (a.role === 'implementer') {
      if (a.scope.includes('api/export.js')) {
        await mkdir(join(cwd, 'api'), { recursive: true });
        await writeFile(join(cwd, 'api/export.js'), 'export { answer } from "../src/index.js";');
        return result.parse({ ...success, outputFiles: ['api/export.js'] });
      }
      await writeFile(join(cwd, 'src/index.js'), 'export const answer = 42;');
      await writeFile(join(cwd, 'src/index.test.js'), `import { test } from 'node:test';
        import { answer } from './index.js'; test('even', () => { if (answer % 2 !== 0) throw Error(); });`);
      return result.parse({ ...success, outputFiles: ['src/index.js', 'src/index.test.js'] });
    }
    if (a.role !== 'auditor') throw new Error(`Unexpected role: ${a.role}`);
    const witnessed = a.obligations.filter(id => !(omit && a.job === 'verdict' && id === 'value'));
    return result.parse({ ...success, witnessed, checkedFiles: a.scope,
      citations: witnessed.map(id => ({ id, path: a.scope[0], reason: 'Checked against the assigned behavior' })) });
  };
  const adapters = { dispatch, index: async () => ({
    fingerprint: 'source', root: env.sourceRoot, files: sources, overview: 'answer', context: async () => '42',
  }) };
  const signal = AbortSignal.timeout(110_000);
  await expect(migrate(spec, 'run', 'verified', signal, adapters)).rejects.toThrow(/Missing obligation verdict/);
  {
    using db = open(database(spec), true);
    expect(db.prepare("SELECT count(*) n FROM current WHERE name='verified'").get()?.n).toBe(0);
    expect(db.prepare(`SELECT unit,status FROM certificates c JOIN assessments a ON a.verification=c.verification
      ORDER BY unit`).all()).toEqual([{ unit: 'api', status: 'certified' }, { unit: 'math', status: 'provisional' }]);
  }
  omit = false;
  const accepted = await migrate(spec, 'resume', 'verified', signal, adapters);
  using db = open(database(spec), true);
  const settlements = db.prepare(`SELECT s.obligation,s.kind,s.status,s.shard FROM shard_settlements s
    JOIN shard_reviews r ON s.round=r.round AND s.shard=r.shard
    JOIN assignments a ON a.id=r.assignment
    JOIN verifications v ON v.attempt=s.attempt AND v.subject=a.target AND v.actual=a.target
    JOIN gates g ON g.verification=v.id AND g.name='oracle-verify' AND g.passed=1
    JOIN gates b ON b.verification=v.id AND b.name='cold-boundary:api' AND b.passed=1
    JOIN gates l ON l.verification=v.id AND l.name='cold-lint:math' AND l.passed=1
    WHERE s.attempt=? AND v.subject=? AND v.kind='cold' AND v.profile=? ORDER BY s.obligation`)
    .all(accepted.attempt, accepted.tree, verificationProfile(spec));
  expect(settlements).toEqual([
    { obligation: 'contract-api', kind: 'routed', status: 'satisfied', shard: 'unit:api' },
    { obligation: 'surface', kind: 'routed', status: 'satisfied', shard: 'unit:api' },
    { obligation: 'value', kind: 'provisional', status: 'satisfied', shard: 'unit:math' },
  ]);
}, 120_000);
