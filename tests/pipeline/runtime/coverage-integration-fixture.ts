import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseMigrationSpec, type CompilationUnitSpec, type MigrationSpec, type SandboxExecRequest } from '../../../src/spec/index.js';
import { fixtureSourceIndex, type FixtureSourceFile } from '../../helpers/fixture-source-index.js';
import { createMemoryMigrationHarness } from '../../helpers/memory-migration-harness.js';
import { createMigrationFixture, writeFixture } from '../../helpers/migration-fixture.js';
import { processResult, type AgentCall, type AgentSelector } from '../../helpers/scripted-migration-io.js';
import { writeVitestTestReport } from '../../helpers/test-reports.js';

export const complete = { status: 'completed' as const, summary: 'Synthetic port', outputFiles: [] as string[] };
export const ports = (unit: string, names: readonly string[], dependsOn: readonly string[] = []): CompilationUnitSpec => ({
  id: unit, name: unit, targetPath: `packages/${unit}`, sourceFiles: names.map(name => `${name}.py`), dependsOn: [...dependsOn],
});
export const source = (symbolName: string, calls: readonly string[] = [], estimatedLines = 20): FixtureSourceFile => ({
  symbolName, path: `${symbolName}.py`, calls, estimatedLines,
});
export const port = (unit: string, name = unit) => `packages/${unit}/src/${name}.ts`;
export const content = (name: string, value = 1) => `export const ${name} = ${value};\n`;
export const text = (cwd: string, path: string) => readFile(join(cwd, path), 'utf8').catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return '';
  throw error;
});

export const greenTest = async (req: SandboxExecRequest) => {
  await writeVitestTestReport(req.env?.['AAMF_TEST_REPORT_DIR'], 1);
  return processResult('structured test passed');
};

type Options = {
  readonly units: readonly CompilationUnitSpec[];
  readonly files: readonly FixtureSourceFile[];
  readonly spec?: (base: MigrationSpec) => unknown;
};

export function coverageHarness(options: Options) {
  return createMemoryMigrationHarness(async root => {
    const h = await createMigrationFixture(root, 'typescript', false, 'every-task');
    for (const file of options.files) {
      await writeFixture(h.sourcePath, file.path,
        `def ${file.symbolName}(x):\n${'    # source fixture\n'.repeat((file.estimatedLines ?? 2) - 2)}    return x\n`);
    }
    const base = parseMigrationSpec({
      ...h.spec,
      target: {
        ...h.spec.target,
        commands: {
          ...h.spec.target.commands,
          build: 'coverage-build', unitBuild: 'coverage-build {unit}',
          test: 'coverage-test', unitTest: 'coverage-test {unit}',
        },
      },
      oracle: {},
    });
    const spec = options.spec ? parseMigrationSpec(options.spec(base)) : base;
    h.script.agent('architect', { stage: 1 }, () => ({
      output: { ...complete, units: [...options.units], patterns: 'Translate the source functions.', boundaryContracts: [], risks: [] },
    }));
    return { ...h, spec, sourceIndexService: fixtureSourceIndex(options.files) };
  });
}

export type CoverageHarness = Awaited<ReturnType<typeof coverageHarness>>;

export function checks(
  h: CoverageHarness,
  build: (req: SandboxExecRequest) => ReturnType<typeof processResult> | Promise<ReturnType<typeof processResult>> = () => processResult('build passed'),
  test = greenTest,
) {
  h.script.command('coverage-build', req => /^coverage-build(?: |$)/.test(req.command), build);
  h.script.command('coverage-test', req => /^coverage-test(?: |$)/.test(req.command), test);
}

export function implement(
  h: CoverageHarness, selector: AgentSelector, edits: Readonly<Record<string, string>>,
  observe?: (call: AgentCall) => void | Promise<void>,
) {
  h.script.agent('implementer', { stage: 3, ...selector }, async call => {
    await observe?.(call);
    return {
      output: { ...complete, taskId: call.request.taskId! },
      edits: Object.entries(edits).map(([path, value]) => ({ path, content: value })),
    };
  });
}

export function audit(h: CoverageHarness, selector: AgentSelector, count = 1) {
  h.script.agent('auditor', { stage: 3, ...selector }, async ({ request, exec }) => {
    const plan = h.read(ledger => ledger.getActivePlan());
    const paths = [
      ...plan!.tasks.filter(task => task.unitId === request.unitId).flatMap(task => task.ownedPaths),
      ...(request.unitId ? [port(request.unitId, 'index'), port(request.unitId, 'spine'), port(request.unitId, 'integrated')] : []),
    ];
    const present = (await Promise.all(paths.map(async path => (await text(exec.cwd, path)) ? path : ''))).filter(Boolean);
    return {
      output: {
        ...complete, coverage: { checkedFiles: [...new Set(present)], checkedSymbols: ['fixture'] }, findings: [],
      },
    };
  }, count);
}

export const cert = (h: CoverageHarness, unit: string) => h.read(ledger => ledger.getUnit(unit)?.cert);

export async function blob(h: CoverageHarness, treeOid: string, path: string) {
  const repo = h.repo();
  const entry = (await repo.readTreeEntries(treeOid)).get(path);
  return entry ? repo.readBlob(entry.oid) : undefined;
}
