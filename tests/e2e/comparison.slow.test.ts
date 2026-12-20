import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { baseline, corpus, options } from '../behavior-corpus.ts';

const candidate = resolve(process.env.AAMF_COMPARE_COMPILED ? 'dist/index.js' : 'src/index.ts');
const reference = process.env.AAMF_COMPARISON_BASE;
const executables = [candidate];
if (reference) {
  const checkout = resolve(reference);
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim();
  if (revision !== baseline) throw new Error(`Expected reference ${baseline}, got ${revision}`);
  executables.push(join(checkout, 'dist/index.js'));
}

const sourceText = 'export const add = (a: number, b: number) => a + b;\n';
const fixture = {
  projectName: 'addition',
  source: { path: './source', language: 'typescript' },
  target: { outputPath: './target', language: 'javascript',
    commands: { build: 'node --check src/index.js', test: 'node --test', testRunner: 'node' } },
  agents: { runtime: 'replay', replayDir: './replay' },
  pipeline: { stateDir: './state' },
};

function exercise(cli: string, scenario: typeof corpus[number]) {
  const cwd = mkdtempSync(resolve('.comparison-'));
  try {
    if (!scenario.missingSource) {
      mkdirSync(join(cwd, 'source'));
      writeFileSync(join(cwd, 'source/index.ts'), sourceText);
    }
    mkdirSync(join(cwd, 'replay'));
    writeFileSync(join(cwd, 'spec.json'), JSON.stringify(fixture));
    const result = spawnSync(process.execPath, [cli, ...scenario.args, ...(scenario.noConfig ? [] : ['-c', 'spec.json'])], {
      cwd, encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, PATH: [resolve(cli, '../../node_modules/.bin'), process.env.PATH].join(delimiter) },
    });
    if (result.error) throw result.error;
    const output = result.status ? result.stderr : result.stdout;
    expect(result.status, `${cli}\n${result.stdout}\n${result.stderr}`).toBe(scenario.status);
    if (scenario.output) expect(output, cli).toMatch(scenario.output);
    expect(existsSync(join(cwd, 'state/run.db')), cli).toBe(false);
    expect(existsSync(join(cwd, 'target')), cli).toBe(false);
    expect(readdirSync(join(cwd, 'replay')), cli).toEqual([]);
    if (!scenario.missingSource) expect(readFileSync(join(cwd, 'source/index.ts'), 'utf8'), cli).toBe(sourceText);
    if (scenario.preflight) {
      const report = z.object({
        ok: z.boolean(), checks: z.array(z.object({
          name: z.string(), ok: z.boolean(), diagnostic: z.string().optional(),
        })).min(1),
      }).parse(JSON.parse(result.stdout));
      const failed = report.checks.filter(check => !check.ok);
      expect(report.ok, cli).toBe(!scenario.missingSource);
      if (scenario.missingSource) expect(failed.some(check => /source/i.test(`${check.name} ${check.diagnostic}`)), cli).toBe(true);
      else expect(failed, cli).toEqual([]);
      return { status: result.status, ready: report.ok, failures: failed.length };
    }
    return { status: result.status, diagnostic: output.trim().length > 0 };
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

it.concurrent.each(corpus)('CLI: $name', scenario => {
  // Compare semantics, not volatile paths, release numbers or presentation.
  const [actual, expected] = executables.map(cli => exercise(cli, scenario));
  if (reference) expect(actual).toEqual(expected);
}, 35_000);

it.concurrent.each(Object.entries(options))('advertises %s controls', (command, flags) => {
  for (const cli of executables) {
    const text = execFileSync(process.execPath, [cli, command, '--help'], { encoding: 'utf8', timeout: 10_000 });
    expect(text).toContain(`aamf ${command}`);
    for (const flag of flags) {
      const help = text.includes(flag) ? text : execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
      expect(help, cli).toContain(flag);
    }
  }
}, 25_000);
