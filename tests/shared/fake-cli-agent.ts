import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Plan, PlanPatch } from '../../src/contracts.ts';
import { preservesPosixMode } from '../../src/platform.ts';

export interface FakeCliStep {
  readonly result: Record<string, unknown>;
  readonly files?: Readonly<Record<string, string | null>>;
  readonly invalidRawOnce?: string;
  readonly exitCode?: number;
  readonly stderr?: string;
  readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
    readonly cache_read_input_tokens?: number;
    readonly cache_creation_input_tokens?: number;
  };
  readonly costUsd?: number;
  readonly requireSourceFile?: string;
  readonly requireAttachment?: boolean;
  readonly requireMcpConfig?: boolean;
}

export interface FakeCliScenario {
  readonly plan: Plan;
  readonly replan?: PlanPatch;
  readonly scaffold: FakeCliStep;
  readonly tasks: Readonly<Record<string, FakeCliStep>>;
  readonly repairs?: readonly (FakeCliStep & {
    readonly matchDiagnostics?: string;
    readonly matchUnitId?: string;
    readonly matchWorkId?: string;
  })[];
  readonly reviews?: Readonly<Record<string, FakeCliStep>>;
  readonly finalize?: FakeCliStep;
  readonly defaultUsage?: {
    readonly input_tokens: number;
    readonly output_tokens: number;
  };
  readonly defaultCostUsd?: number;
}

const SCRIPT_SOURCE = [
  '#!/usr/bin/env node',
  "import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';",
  "import { dirname, join } from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  '',
  'const argv = process.argv.slice(2);',
  "if (argv.includes('--version')) {",
  "  process.stdout.write('fake-claude 1.0.0\\n');",
  '  process.exit(0);',
  '}',
  '',
  'function flagValue(flag) {',
  '  const index = argv.indexOf(flag);',
  '  return index >= 0 ? argv[index + 1] : undefined;',
  '}',
  '',
  'function section(prompt, heading) {',
  '  const prefix = `## ${heading}\\n`;',
  '  const start = prompt.indexOf(prefix);',
  '  if (start < 0) return undefined;',
  '  const rest = prompt.slice(start + prefix.length);',
  "  const next = rest.search(/\\n## /);",
  '  return (next >= 0 ? rest.slice(0, next) : rest).trim();',
  '}',
  '',
  'function parseJob(prompt) {',
  '  const match = /^## Job \\(([^)]+)\\)$/m.exec(prompt);',
  '  if (!match) throw new Error("Missing Job section in prompt");',
  '  return match[1];',
  '}',
  '',
  'function parseJsonSection(prompt, heading) {',
  '  const raw = section(prompt, heading);',
  '  return raw ? JSON.parse(raw) : undefined;',
  '}',
  '',
  'const scriptDir = dirname(fileURLToPath(import.meta.url));',
  "const scenario = JSON.parse(readFileSync(join(scriptDir, 'scenario.json'), 'utf8'));",
  "const prompt = flagValue('-p') ?? '';",
  'const job = parseJob(prompt);',
  "const unit = parseJsonSection(prompt, 'Unit');",
  "const task = parseJsonSection(prompt, 'Task');",
  "const diagnostics = section(prompt, 'Check Diagnostics') ?? '';",
  "const correction = section(prompt, 'Response Correction Required');",
  "const hasMcp = argv.includes('--mcp-config');",
  '',
  'function selectStep() {',
  "  if (job === 'plan') return { result: { status: 'pass', summary: 'Planned migration', findings: [], plan: scenario.plan } };",
  "  if (job === 'replan') return { result: { status: 'pass', summary: 'Replanned unit', findings: [], planPatch: scenario.replan } };",
  "  if (job === 'scaffold') return scenario.scaffold;",
  "  if (job === 'task') {",
  '    const step = task && scenario.tasks[task.id];',
  '    if (!step) throw new Error(`No fake CLI step for task ${task?.id}`);',
  '    return step;',
  '  }',
  "  if (job === 'repair') {",
  '    const list = scenario.repairs ?? [];',
  '    const match = list.find(candidate => {',
  '      if (candidate.matchUnitId && unit?.id !== candidate.matchUnitId) return false;',
  '      if (candidate.matchDiagnostics && !diagnostics.includes(candidate.matchDiagnostics)) return false;',
  '      return true;',
  '    }) ?? list[0];',
  "    return match ?? { result: { status: 'pass', summary: 'Repaired', findings: [] } };",
  '  }',
  "  if (job === 'review') {",
  '    const key = task?.id ?? unit?.id ?? "workspace";',
  "    return scenario.reviews?.[key] ?? scenario.reviews?.default ?? { result: { status: 'pass', summary: 'Review passed', findings: [] } };",
  '  }',
  "  if (job === 'finalize') {",
  "    return scenario.finalize ?? { result: { status: 'pass', summary: 'Finalized', findings: [] } };",
  '  }',
  "  return { result: { status: 'pass', summary: 'Completed', findings: [] } };",
  '}',
  '',
  'const step = selectStep();',
  'if (step.requireSourceFile) {',
  '  const srcRoot = process.env.AAMF_SOURCE_PATH;',
  '  if (!srcRoot || !existsSync(join(srcRoot, step.requireSourceFile))) {',
  '    process.stderr.write(`Missing readable source file: ${step.requireSourceFile}\\n`);',
  '    process.exit(2);',
  '  }',
  '}',
  'if (step.requireMcpConfig && !hasMcp) {',
  "  process.stderr.write('Missing --mcp-config for Lore retrieval\\n');",
  '  process.exit(2);',
  '}',
  'if (step.requireAttachment) {',
  '  const inputDir = process.env.AAMF_INPUT_PATH;',
  '  const match = /\\$AAMF_INPUT_PATH\\/([^\\s]+)/.exec(prompt);',
  '  if (!inputDir || !match || !existsSync(join(inputDir, match[1]))) {',
  "    process.stderr.write('Missing prompt attachment in AAMF_INPUT_PATH\\n');",
  '    process.exit(2);',
  '  }',
  '}',
  'if (step.exitCode && step.exitCode !== 0) {',
  "  process.stderr.write(step.stderr ?? 'Simulated CLI error\\n');",
  '  process.exit(step.exitCode);',
  '}',
  'if (step.files && (!step.invalidRawOnce || correction)) {',
  '  for (const [relPath, contents] of Object.entries(step.files)) {',
  '    const dest = join(process.cwd(), relPath);',
  '    if (contents === null) {',
  '      if (existsSync(dest)) unlinkSync(dest);',
  '    } else {',
  '      mkdirSync(dirname(dest), { recursive: true });',
  "      writeFileSync(dest, contents, 'utf8');",
  '    }',
  '  }',
  '}',
  'const payload = step.invalidRawOnce && !correction ? step.invalidRawOnce : JSON.stringify(step.result);',
  'const envelope = {',
  "  type: 'result',",
  "  subtype: 'success',",
  '  is_error: false,',
  "  model: flagValue('--model') ?? 'fake-claude-model',",
  '  result: payload,',
  '  total_cost_usd: step.costUsd ?? scenario.defaultCostUsd ?? 0.002,',
  '  usage: step.usage ?? scenario.defaultUsage ?? { input_tokens: 120, output_tokens: 45 },',
  '};',
  "process.stdout.write(JSON.stringify(envelope) + '\\n');",
].join('\n') + '\n';

export async function createFakeCliAgent(dir: string, scenario: FakeCliScenario): Promise<string> {
  await mkdir(dir, { recursive: true });
  const scriptPath = join(dir, 'agent.mjs');
  const scenarioPath = join(dir, 'scenario.json');
  await writeFile(scenarioPath, JSON.stringify(scenario, null, 2), 'utf8');
  await writeFile(scriptPath, SCRIPT_SOURCE, 'utf8');
  if (preservesPosixMode()) {
    await chmod(scriptPath, 0o755);
    return scriptPath;
  }
  const cmdPath = join(dir, 'agent.cmd');
  await writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
  return cmdPath;
}
