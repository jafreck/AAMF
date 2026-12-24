import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { path, type Environment, type Verification } from '../contracts.ts';
import type { Spec } from '../spec.ts';
import { disposable, files, type Job } from './sandbox.ts';

const baseline = z.array(z.tuple([path, z.base64()])).nonempty()
  .refine(values => values.some(([, data]) => data.length), 'Empty oracle baseline')
  .refine(values => new Set(values.map(([name]) => name)).size === values.length, 'Duplicate oracle baseline entry');

export function validateBaseline(data: string) {
  return baseline.parse(JSON.parse(data));
}

export function baselineScenarios(data: string) {
  const manifest = validateBaseline(data).find(([name]) => name === 'manifest.json');
  if (!manifest) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(manifest[1], 'base64').toString('utf8'));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { cases?: unknown }).cases)) return [];
  return (parsed as { cases: unknown[] }).cases.flatMap(item =>
    item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string' ? [(item as { id: string }).id] : []);
}

async function serialize(dir: string) {
  const entries = [];
  for (const name of await files(dir)) entries.push([name, await readFile(join(dir, name), 'base64')]);
  return JSON.stringify(baseline.parse(entries));
}

export async function captureBaseline(spec: Spec, env: Environment): Promise<string> {
  const oracle = spec.oracle;
  if (!oracle) throw new Error('No oracle configured');
  return disposable(spec, { cwd: env.sourceRoot, sourceRoot: env.sourceRoot, signal: env.signal }, async job => {
    await job.run(oracle.captureCommand, {}, { oracle: true, capture: true });
    return serialize(job.oracle);
  });
}

async function restore(job: Job, subject: Verification) {
  if (!subject.baseline) throw new Error('Missing oracle baseline');
  for (const [name, data] of validateBaseline(subject.baseline)) {
    const dest = join(job.oracle, name);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, data, { encoding: 'base64', flag: 'wx', mode: 0o400 });
  }
}

export type RecordGate = (name: string, run: (waive: (id: string) => void) => Promise<string>) => Promise<boolean>;

export function oracleCommands(spec: Spec, subject: Pick<Verification, 'scope'>) {
  const config = spec.oracle;
  if (!config || (subject.scope !== 'workspace' && subject.scope !== 'cold')) return [];
  const commands = [
    ['verify', config.verifyCommand],
    ['differential', config.differentialCommand],
    ...(spec.verification.assurance === 'certified' ? [['mutation', config.mutationCommand]] : []),
  ];
  return commands.filter((pair): pair is [string, string] => pair[1] !== undefined);
}

export async function oracleGates(spec: Spec, subject: Verification, job: Job, vars: Record<string, string>, gate: RecordGate,
  builds: readonly ((job: Job) => Promise<string>)[]) {
  const commands = oracleCommands(spec, subject);
  let loaded = false;
  for (const [name, command] of commands) {
    if (!await gate(`oracle-${name}`, async () => {
      if (name === 'mutation') {
        const comparisons = commands.filter(([kind]) => kind === 'verify' || kind === 'differential');
        for (const mutate of [false, true]) {
          await disposable(spec, { ...subject, scope: 'cold', tree: job.tree }, async copy => {
            await restore(copy, subject);
            if (mutate) {
              await copy.run(command, vars, { oracle: true, mutation: true });
              if (await serialize(copy.oracle) !== subject.baseline) throw new Error('Mutation changed its baseline');
            }
            // A compile failure is not evidence that the comparator detected a behavioral defect.
            for (const build of builds) await build(copy);
            let mismatch = false;
            for (const [, compare] of comparisons) {
              const result = await copy.run(compare, vars, { oracle: true, alternateExit: mutate ? 1 : undefined });
              if (await serialize(copy.oracle) !== subject.baseline) throw new Error('Mutation check changed its baseline');
              mismatch ||= result.exitCode === 1;
            }
            if (mutate && !mismatch) throw new Error('Behavioral checks accepted the mutation');
          });
        }
        return 'Clean control passed and a behavioral check rejected the mutation';
      }
      if (!loaded) await restore(job, subject);
      loaded = true;
      const result = await job.run(command.replaceAll('{unit}', vars.AAMF_UNIT_PACKAGE ?? ''), vars, { oracle: true });
      if (await serialize(job.oracle) !== subject.baseline) throw new Error('Oracle changed its baseline');
      return result.stdout.trim() || 'Passed';
    })) return;
  }
}
