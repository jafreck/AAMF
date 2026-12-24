import { fixture } from '../../shared/verification.ts';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { captureBaseline, validateBaseline } from '../../../src/verification/index.ts';

const node = (code: string) => `${process.execPath} -e "${code}"`;

it('round-trips binary baselines, checks both mutation controls, and rejects accidental oracle success', async () => {
  const { spec, verify, env } = await fixture();
  spec.oracle = {
    captureCommand: node(
      "const fs=require('fs'),p=require('path');const d=p.join(process.env.AAMF_ORACLE_DIR,'nested');fs.mkdirSync(d,{recursive:true});fs.copyFileSync('input',p.join(d,'data'));",
    ),
    verifyCommand: node(
      "const fs=require('fs'),p=require('path');if(!fs.readFileSync(p.join(process.env.AAMF_SOURCE_PATH,'input')).equals(fs.readFileSync(p.join(process.env.AAMF_ORACLE_DIR,'nested','data'))))process.exit(1);if(!fs.readFileSync('src/index.js','utf8').includes('42'))process.exit(1);",
    ),
    differentialCommand: node(
      "if(process.env.AAMF_TARGET_PATH.toLowerCase()!==process.cwd().toLowerCase())process.exit(1);",
    ),
    mutationCommand: node("require('fs').writeFileSync('src/index.js','broken');"),
  };
  const baseline = await captureBaseline(spec, env);
  expect((await verify('workspace', { baseline })).at(-1)).toMatchObject({ name: 'oracle-mutation', passed: true });
  expect(await readFile(join(env.cwd, 'src/index.js'), 'utf8')).toContain('42');
  spec.oracle.mutationCommand = node("require('fs').writeFileSync('src/index.js','42');");
  expect((await verify('cold', { baseline })).at(-1)).toMatchObject({ name: 'oracle-mutation', passed: false });
  spec.oracle.mutationCommand = node("require('fs').writeFileSync('src/index.js','const =');");
  expect((await verify('cold', { baseline })).at(-1)).toMatchObject({ name: 'oracle-mutation', passed: false });
  expect((await verify()).at(-1)).toMatchObject({ name: 'oracle-verify', passed: false });
  spec.oracle.captureCommand = node('process.exit(0);');
  await expect(captureBaseline(spec, env)).rejects.toThrow();
});

it('distinguishes behavioral mismatch from oracle setup failure and verifier edits', async () => {
  const { spec, env, verify } = await fixture();
  spec.oracle = {
    captureCommand: node(
      "const fs=require('fs'),p=require('path');fs.copyFileSync('input',p.join(process.env.AAMF_ORACLE_DIR,'data'));",
    ),
    verifyCommand: node("if(!require('fs').readFileSync('src/index.js','utf8').includes('42'))process.exit(2);"),
    mutationCommand: node("require('fs').writeFileSync('src/index.js','broken');"),
  };
  const baseline = await captureBaseline(spec, env);
  expect(() => validateBaseline('[["sample","YQ=="],["sample","YQ=="]]')).toThrow('Duplicate');
  expect((await verify('workspace', { baseline })).at(-1)).toMatchObject({ name: 'oracle-mutation', passed: false, exitCode: 2 });
  spec.oracle.verifyCommand = node(
    "const fs=require('fs');if(!fs.readFileSync('src/index.js','utf8').includes('42')){fs.writeFileSync('src/index.js','edited');process.exit(1);}",
  );
  expect((await verify('workspace', { baseline })).at(-1)).toMatchObject({
    name: 'oracle-mutation', passed: false, diagnostics: expect.stringContaining('modified'),
  });

  spec.oracle.verifyCommand = node(
    "console.log('AAMF_ORACLE_FINDINGS_V1 '+JSON.stringify({findings:[{id:'wrong',severity:'major',category:'mismatch',message:'wrong',repairPaths:['src/index.js']}]}));process.exit(1);",
  );
  expect((await verify('workspace', { baseline })).at(-1)).toMatchObject({
    name: 'oracle-verify', passed: false, exitCode: 1, findings: [{ id: 'wrong', paths: ['src/index.js'] }],
  });
});
