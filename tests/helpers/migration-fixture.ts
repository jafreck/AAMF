import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseMigrationSpec, type CompilationUnitSpec, type SandboxExecRequest } from '../../src/spec/index.js';
import { fixtureSourceIndex } from './fixture-source-index.js';
import { processResult, ScriptedMigrationIO, type AgentSelector } from './scripted-migration-io.js';
import { replaySourcePolicy, replaySourcePolicyCommand } from './source-policy.js';
import { writeVitestTestReport } from './test-reports.js';
import { readAssignedAuditFiles } from './deferred-audit-fixture.js';

const sourceFile = 'increment.py';
const fixtureUnit: CompilationUnitSpec = {
  id: 'core', name: 'Core', targetPath: 'packages/core', sourceFiles: [sourceFile], dependsOn: [],
};
const baseOutput = { status: 'completed', summary: 'Fixture response', outputFiles: [] } as const;
export const sourceMcp = 'http://127.0.0.1:10101/mcp';

export async function writeFixture(root: string, file: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), content, 'utf8');
}

export async function createMigrationFixture(
  root: string, language: 'typescript' | 'javascript' = 'typescript', seedSource = true,
  sampleRate = 0,
) {
  const sourcePath = join(root, 'source');
  const targetPath = join(root, 'target');
  const stateDir = join(root, 'state');
  const targetFile = `packages/core/src/increment.${language === 'javascript' ? 'js' : 'ts'}`;
  const testFile = `packages/core/src/increment.test.${language === 'javascript' ? 'js' : 'ts'}`;
  const e2eFile = `packages/core/src/increment.e2e.test.${language === 'javascript' ? 'js' : 'ts'}`;
  const docsFile = 'migration-notes.md';
  const script = new ScriptedMigrationIO();
  const spec = parseMigrationSpec({
    projectName: 'scripted-integration',
    source: { path: sourcePath, language: 'python' },
    target: {
      outputPath: targetPath,
      language,
      commands: {
        build: 'fixture-build', unitBuild: 'fixture-build {unit}',
        test: 'fixture-test', unitTest: 'fixture-test {unit}', testRunner: 'vitest', lint: 'fixture-lint',
        unitBoundaryCheck: 'fixture-boundary {unit}',
      },
    },
    policy: { sourcePolicyCommand: replaySourcePolicyCommand },
    oracle: { captureCommand: 'fixture-capture', verifyCommand: 'fixture-verify' },
    agents: { runtime: 'claude-code', concurrency: 2 },
    verification: { sampleRate, maxTaskRetries: 0, maxUnitRetries: 0, maxConvergenceRounds: 2 },
    pipeline: { stateDir, coalesceSmallTasks: false },
  });
  if (seedSource) await writeFixture(sourcePath, sourceFile, 'def increment(x):\n    return x + 1\n');

  const addend = async (request: SandboxExecRequest): Promise<number | undefined> => {
    try {
      const text = await readFile(join(request.cwd, targetFile), 'utf8');
      const match = /return x \+ (\d+);/.exec(text);
      return match ? Number(match[1]) : Number.NaN;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    }
  };
  const matchCommand = (name: string) => (request: SandboxExecRequest) =>
    request.command === name || request.command.startsWith(`${name} `);
  const output = (add: number, negativeOverride?: number) => {
    const branch = negativeOverride === undefined ? '' : `if (x < 0) return ${negativeOverride}; `;
    return `export function increment(x${language === 'typescript' ? ': number' : ''}) { ${branch}return x + ${add}; }\n`;
  };
  script.command('fixture-build', matchCommand('fixture-build'), async request =>
    Number.isNaN(await addend(request)) ? processResult('', 1, `${targetFile}: invalid increment`) : processResult('build passed'));
  script.command('fixture-lint', matchCommand('fixture-lint'), () => processResult('lint passed'));
  script.command('fixture-boundary', matchCommand('fixture-boundary'), async request => {
    const path = request.env?.['AAMF_UNIT_PATH'];
    const packageName = request.env?.['AAMF_UNIT_PACKAGE'];
    if (!path || !packageName) return processResult('', 1, 'Missing fixture boundary identity');
    const manifest: unknown = JSON.parse(await readFile(join(request.cwd, path, 'package.json'), 'utf8'));
    return manifest && typeof manifest === 'object' && 'name' in manifest && manifest.name === packageName
      ? processResult('boundary package verified') : processResult('', 1, 'Boundary package mismatch');
  });
  script.command(replaySourcePolicyCommand, request => request.command === replaySourcePolicyCommand, request => replaySourcePolicy(request)!);
  script.command('fixture-test', matchCommand('fixture-test'), async request => {
    const observed = await addend(request);
    if (observed !== undefined && observed !== 1) return processResult('', 1, `${targetFile}: increment(41) was ${41 + observed}, expected 42`);
    const suite = await readFile(join(request.cwd, e2eFile), 'utf8').catch(error => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (suite !== undefined && (!suite.includes(`increment(41) === ${41 + (observed ?? Number.NaN)}`))) {
      return processResult('', 1, `${e2eFile}: incorrect finalization test expectation`);
    }
    await writeVitestTestReport(request.env?.['AAMF_TEST_REPORT_DIR'], 1);
    return processResult('test completed');
  });
  script.command('fixture-capture', matchCommand('fixture-capture'), async request => {
    const dir = request.env?.['AAMF_ORACLE_DIR'];
    const rel = dir ? relative(stateDir, resolve(dir)) : '..';
    if (!dir || rel === '..' || rel.startsWith(`..${sep}`)) throw new Error('Missing fixture baseline directory');
    await writeFixture(dir, 'expected.txt', '42\n0\n');
    return processResult('captured');
  });
  script.command('fixture-verify', matchCommand('fixture-verify'), async request => {
    const dir = request.env?.['AAMF_ORACLE_DIR'];
    if (!dir) throw new Error('Missing oracle baseline');
    const [positive, negative] = (await readFile(join(dir, 'expected.txt'), 'utf8')).trim().split('\n').map(Number);
    const value = (await addend(request)) ?? Number.NaN;
    const branch = /if \(x < 0\) return (\d+);/.exec(await readFile(join(request.cwd, targetFile), 'utf8'));
    const negativeResult = branch ? Number(branch[1]) : -1 + value;
    return 41 + value === positive && negativeResult === negative ? processResult('matches baseline')
      : processResult(`${targetFile}: oracle mismatch: expected increment(-1) = ${negative}, received ${negativeResult}`, 1);
  });

  return {
    script, sourcePath, targetPath, stateDir, targetFile, testFile, e2eFile, docsFile, spec, output,
    sourceIndexService: fixtureSourceIndex([{ path: sourceFile, symbolName: 'increment' }], sourceMcp),
    architect(attempt = 1, selector: AgentSelector = {}) {
      script.agent('architect', { stage: 1, attempt, ...selector }, () => ({
        output: { ...baseOutput, outputFiles: [], units: [fixtureUnit], patterns: 'Translate increment.', boundaryContracts: [], risks: [] },
      }));
    },
    implement(add = 1, selector: AgentSelector = {}, negativeOverride?: number) {
      script.agent('implementer', { stage: 3, unitId: 'core', ...selector }, ({ request }) => {
        if (!request.taskId) throw new Error('Implementer dispatch lacks a task ID');
        return {
          output: { ...baseOutput, outputFiles: [], taskId: request.taskId, },
          edits: [{ path: targetFile, content: output(add, negativeOverride) }, { path: testFile, content: 'export const expected = 42;\n' }],
        };
      });
    },
    audit(stage: 3 | 5, count = 1, selector: Pick<AgentSelector, 'scope'> = {}) {
      script.agent('auditor', { stage, ...selector }, async ({ exec }) => ({
        output: { ...baseOutput, outputFiles: [], coverage: {
          checkedFiles: [...new Set([targetFile, testFile, ...await readAssignedAuditFiles(exec)])], checkedSymbols: ['increment'],
        }, findings: [] },
      }), count);
    },
    finalize(options: { readonly artifacts?: boolean; readonly docsOnly?: boolean; readonly failDocs?: boolean; readonly beforeDocs?: () => Promise<void> } = {}) {
      if (!options.docsOnly) script.agent('e2e-tester', { stage: 5 }, () => ({
        output: { ...baseOutput, outputFiles: options.artifacts ? [e2eFile] : [], },
        edits: options.artifacts ? [{ path: e2eFile, content: 'import { increment } from "./increment";\nexport const matches = increment(41) === 42;\n' }] : [],
      }));
      if (options.failDocs) {
        script.agent('doc-writer', { stage: 5 }, () => ({ raw: 'invalid document response' }), 1 + spec.verification.maxFinalRetries);
        return;
      }
      script.agent('doc-writer', { stage: 5 }, async () => {
        await options.beforeDocs?.();
        return {
          output: { ...baseOutput, outputFiles: options.artifacts ? [docsFile] : [], },
          edits: options.artifacts ? [{ path: docsFile, content: '# Increment migration\n\n`increment(41)` returns 42.\n' }] : [],
        };
      });
    },
  };
}
