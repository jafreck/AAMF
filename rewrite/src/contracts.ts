import { z } from 'zod';

export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
export const path = z.string().min(1).refine(value => !/[\0\\:\r\n]/.test(value)
  && value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'));
export const scope = z.union([path, z.literal('.')]);
export const issue = z.strictObject({
  id, message: z.string().min(1), paths: z.array(scope).min(1), obligations: z.array(id).default([]),
});
export type Issue = z.infer<typeof issue>;
export const task = z.strictObject({
  id, description: z.string().min(1), sources: z.array(path).min(1), paths: z.array(path).min(1),
  dependsOn: z.array(id).default([]), obligations: z.array(id).default([]),
});
export const unit = z.strictObject({
  id, root: scope, contract: z.string().min(1), dependsOn: z.array(id).default([]),
  mode: z.enum(['serial', 'wide']), tasks: z.array(task).min(1),
  spine: z.array(path).default([]), wiring: z.record(path, z.string()).default({}),
  evolves: z.array(id).optional(),
});
export const proposal = z.strictObject({
  architecture: z.string().min(1), units: z.array(unit).min(1),
  obligations: z.array(z.strictObject({ id, description: z.string().min(1) })).min(1),
  finalization: z.strictObject({ tests: z.array(path).min(1), documentation: z.array(path).min(1) }),
});
export type Plan = z.infer<typeof proposal>;
export type Unit = z.infer<typeof unit>;
export type Task = z.infer<typeof task>;
export interface Source {
  fingerprint: string;
  root: string;
  files: readonly string[];
  context(files: readonly string[]): Promise<string>;
  overview: string;
}

export const role = z.enum(['architect', 'scaffolder', 'implementer', 'integrator', 'resolver', 'auditor', 'e2e-tester', 'doc-writer']);
export type Role = z.infer<typeof role>;
export const result = z.strictObject({
  status: z.enum(['pass', 'failed']), summary: z.string(),
  findings: z.array(issue).default([]), witnessed: z.array(id).default([]), plan: proposal.optional(),
  confirmed: z.array(id).optional(),
});
export type Result = z.infer<typeof result>;
export interface Assignment {
  readonly role: Role;
  readonly workId: string;
  readonly attempt: number;
  readonly source: string;
  readonly plan: string | null;
  readonly target: string;
  readonly scope: readonly string[];
  readonly obligations: readonly string[];
  readonly contract: string;
  readonly architecture: string;
  readonly instructions: string;
  readonly context: string;
  readonly findings: readonly Issue[];
}
export interface Usage {
  input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number;
}
export interface Accounting {
  start(prefixHash: string, model: string, promptHash: string): string;
  finish(id: string, usage: Usage, error?: string): void;
}
export interface Environment {
  cwd: string;
  sourceRoot: string;
  signal: AbortSignal;
}
export type Dispatch = (assignment: Assignment, env: Environment, accounting: Accounting) => Promise<Result>;
export interface Revision { commit: string; tree: string }
export interface Gate {
  name: string;
  passed: boolean;
  diagnostics: string;
  durationMs: number;
}
export interface Verification extends Environment {
  scope: 'task' | 'unit' | 'workspace' | 'cold' | 'scaffold';
  stage?: number;
  unit?: Unit;
  baseline?: string;
}
export type Verify = (subject: Verification) => Promise<Gate[]>;
