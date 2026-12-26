import { fixture } from '../../shared/verification.ts';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const node = (code: string) => `${process.execPath} -e "${code}"`;

it('verifies oracle behavior and differential checks without modifying candidates', async () => {
  const { spec, verify, env } = await fixture();
  spec.oracle = {
    verifyCommand: node(
      "const fs=require('fs'),p=require('path');if(fs.readFileSync(p.join(process.env.AAMF_SOURCE_PATH,'input')).length===0)process.exit(1);if(!fs.readFileSync('src/index.js','utf8').includes('42'))process.exit(1);",
    ),
    differentialCommand: node(
      "if(process.env.AAMF_TARGET_PATH.toLowerCase()!==process.cwd().toLowerCase())process.exit(1);",
    ),
  };
  expect((await verify('workspace')).at(-1)).toMatchObject({ name: 'oracle-differential', passed: true });
  expect(await readFile(join(env.cwd, 'src/index.js'), 'utf8')).toContain('42');
  spec.oracle.verifyCommand = node("if(!require('fs').readFileSync('src/index.js','utf8').includes('99'))process.exit(1);");
  expect((await verify('workspace')).at(-1)).toMatchObject({ name: 'oracle-verify', passed: false, exitCode: 1 });
});

it('distinguishes behavioral mismatch from oracle setup failure and verifier edits', async () => {
  const { spec, verify } = await fixture();
  spec.oracle = {
    verifyCommand: node("if(!require('fs').readFileSync('src/index.js','utf8').includes('99'))process.exit(2);"),
  };
  expect((await verify('workspace')).at(-1)).toMatchObject({ name: 'oracle-verify', passed: false, exitCode: 2 });
  spec.oracle.verifyCommand = node(
    "const fs=require('fs');if(!fs.readFileSync('src/index.js','utf8').includes('99')){fs.writeFileSync('src/index.js','edited');process.exit(1);}",
  );
  expect((await verify('workspace')).at(-1)).toMatchObject({
    name: 'oracle-verify', passed: false, diagnostics: expect.stringContaining('modified'),
  });

  spec.oracle.verifyCommand = node(
    "console.log('AAMF_ORACLE_FINDINGS_V1 '+JSON.stringify({findings:[{id:'wrong',severity:'major',category:'mismatch',message:'wrong',repairPaths:['src/index.js']}]}));process.exit(1);",
  );
  expect((await verify('workspace')).at(-1)).toMatchObject({
    name: 'oracle-verify', passed: false, exitCode: 1, findings: [{ id: 'wrong', paths: ['src/index.js'] }],
  });
});
