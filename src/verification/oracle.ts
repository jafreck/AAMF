import type { Verification } from '../contracts.ts';
import type { Spec } from '../spec.ts';
import type { Job } from './sandbox.ts';

export type RecordGate = (name: string, run: (waive: (id: string) => void) => Promise<string>) => Promise<boolean>;

export function oracleCommands(spec: Spec, subject: Pick<Verification, 'scope'>) {
  const config = spec.oracle;
  if (!config || (subject.scope !== 'workspace' && subject.scope !== 'cold')) return [];
  const commands = [
    ['verify', config.verifyCommand],
    ['differential', config.differentialCommand],
  ];
  return commands.filter((pair): pair is [string, string] => pair[1] !== undefined);
}

export async function oracleGates(spec: Spec, subject: Verification, job: Job, vars: Record<string, string>, gate: RecordGate) {
  const commands = oracleCommands(spec, subject);
  for (const [name, command] of commands) {
    if (!await gate(`oracle-${name}`, async () => {
      const result = await job.run(command.replaceAll('{unit}', vars.AAMF_UNIT_PACKAGE ?? ''), vars, { oracle: true });
      return [result.stdout, result.stderr].map(text => text.trim()).filter(Boolean).join('\n') || 'Passed';
    })) return;
  }
}
