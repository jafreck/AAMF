import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { path, type Environment, type Verification } from '../contracts.ts';
import type { Spec } from '../spec.ts';
import { disposable, files, type Job } from './sandbox.ts';

const baseline = z.array(z.tuple([path, z.base64()])).nonempty()
  .refine(values => values.some(([, data]) => data.length), 'Empty oracle baseline');

async function serialize(dir: string) {
  const entries = [];
  for (const name of await files(dir)) entries.push([name, await readFile(join(dir, name), 'base64')]);
  return JSON.stringify(baseline.parse(entries));
}

export async function captureBaseline(spec: Spec, env: Environment): Promise<string> {
  const oracle = spec.oracle;
  if (!oracle) throw new Error('No oracle configured');
  return disposable(spec, { ...env, cwd: env.sourceRoot }, async job => {
    await job.run(oracle.captureCommand, {}, { oracle: true, capture: true });
    return serialize(job.oracle);
  });
}

async function restore(job: Job, subject: Verification) {
  if (!subject.baseline) throw new Error('Missing oracle baseline');
  for (const [name, data] of baseline.parse(JSON.parse(subject.baseline))) {
    const dest = join(job.oracle, name);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, data, { encoding: 'base64', flag: 'wx' });
  }
}

export type RecordGate = (name: string, run: () => Promise<string>) => Promise<boolean>;

export async function oracleGates(spec: Spec, subject: Verification, job: Job, vars: Record<string, string>, gate: RecordGate) {
  const config = spec.oracle;
  if (!config || subject.scope === 'scaffold' || subject.scope === 'task') return;
  const full = [['verify', config.verifyCommand], ['differential', config.differentialCommand]] as const;
  const commands = subject.scope === 'unit'
    ? [['unit', config.unitCommand], ['slice', config.sliceCommands?.[subject.unit!.id]]]
    : [...full, ['policy', config.policyCommand]];
  let loaded = false;
  for (const [name, command] of commands) {
    if (!command) continue;
    if (!await gate(`oracle-${name}`, async () => {
      if (!loaded) await restore(job, subject);
      loaded = true;
      const result = await job.run(command.replaceAll('{unit}', vars.AAMF_UNIT_PACKAGE ?? ''), vars, { oracle: true });
      if (await serialize(job.oracle) !== subject.baseline) throw new Error('Oracle changed its baseline');
      return result.stdout.trim() || 'Passed';
    })) return;
  }
  const mutation = config.mutationCommand;
  if (subject.scope === 'unit' || !mutation) return;
  await gate('oracle-mutation', async () => {
    for (const mutate of [false, true]) {
      await disposable(spec, subject, async copy => {
        await restore(copy, subject);
        if (mutate) {
          await copy.run(mutation, vars, { oracle: true });
          if (!(await copy.changed()).length) throw new Error('Mutation did not change a candidate file');
        }
        let mismatch = false;
        for (const [, command] of full) {
          if (!command) continue;
          const result = await copy.run(command, vars, { oracle: true, alternateExit: mutate ? 1 : undefined });
          mismatch ||= result.exitCode === 1;
        }
        if (await serialize(copy.oracle) !== subject.baseline) throw new Error('Mutation check changed its baseline');
        if (mutate && !mismatch) throw new Error('Behavioral checks accepted the mutation');
      });
    }
    return 'Clean control passed and a behavioral check rejected the mutation';
  });
}
