import { execFile as execFileCb } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createDispatch } from '../../../src/agents/index.ts';
import { buildPrompt } from '../../../src/agents/prompt.ts';
import { applyReplay } from '../../../src/agents/replay.ts';
import { parseConfig, type Spec } from '../../../src/config.ts';
import type { Plan } from '../../../src/contracts.ts';
import { lorePathForRun, readLoreClusterGraph } from '../../../src/knowledge/index.ts';
import { preservesPosixMode } from '../../../src/platform.ts';
import { preflight } from '../../../src/preflight.ts';
import { database, deliver, migrate, preview, rewind, undo } from '../../../src/run.ts';
import { queryRun, readFacts } from '../../../src/state/read-model.ts';
import { createFakeCliAgent, type FakeCliScenario } from '../../shared/fake-cli-agent.ts';
import { createRecordingDispatch } from '../../shared/replay-recorder.ts';

const execFile = promisify(execFileCb);
const pythonBin = preservesPosixMode() ? 'python3' : 'python';

async function writeTsSourceFixture(sourceDir: string) {
  await mkdir(sourceDir, { recursive: true });
  await writeFile(
    join(sourceDir, 'package.json'),
    JSON.stringify({ name: 'e2e-source', private: true, type: 'module' }, null, 2) + '\n',
    'utf8',
  );
  await writeFile(
    join(sourceDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
      },
      include: ['math.ts', 'format.ts', 'app.ts'],
    }, null, 2) + '\n',
    'utf8',
  );
  await writeFile(
    join(sourceDir, 'math.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
    'utf8',
  );
  await writeFile(
    join(sourceDir, 'format.ts'),
    'export function label(name: string, value: number): string {\n  return `${name}=${value}`;\n}\n',
    'utf8',
  );
  await writeFile(
    join(sourceDir, 'app.ts'),
    [
      "import { add } from './math.ts';",
      "import { label } from './format.ts';",
      '',
      'export function summary(a: number, b: number): string {',
      "  return label('sum', add(a, b));",
      '}',
    ].join('\n') + '\n',
    'utf8',
  );
  await writeFile(
    join(sourceDir, 'oracle.mjs'),
    [
      "import { join } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const { summary } = await import(pathToFileURL(join(process.env.RAA_TARGET_PATH, 'src', 'app', 'app.js')).href);",
      "if (summary(4, 6) !== 'sum=10') {",
      "  console.error('ORACLE_MISMATCH: expected sum=10');",
      '  process.exit(1);',
      '}',
    ].join('\n') + '\n',
    'utf8',
  );
}

async function listExportedFiles(targetDir: string, ref: string): Promise<string[]> {
  const { stdout } = await execFile('git', ['ls-tree', '-r', '--name-only', ref], { cwd: targetDir });
  return stdout.trim().split('\n').filter(Boolean).sort();
}

function makeJsScenario(): { readonly plan: Plan; readonly scenario: FakeCliScenario } {
  const plan: Plan = {
    architecture: 'Three modular JS units mirroring math, format, and app.',
    skippedSources: [],
    skippedScopes: [],
    skippedSymbols: [],
    dependencyBreaks: [],
    units: [
      {
        id: 'math',
        root: 'src/math',
        contract: 'Exports add(a, b)',
        dependsOn: [],
        sources: ['math.ts'],
        sourceLines: 3,
        planState: 'planned',
        tasks: [{
          id: 'math-impl',
          description: 'Port math.ts',
          sources: ['math.ts'],
          paths: ['src/math/math.js'],
          dependsOn: [],
        }],
      },
      {
        id: 'format',
        root: 'src/format',
        contract: 'Exports label(name, value)',
        dependsOn: [],
        sources: ['format.ts'],
        sourceLines: 3,
        planState: 'planned',
        tasks: [{
          id: 'format-impl',
          description: 'Port format.ts',
          sources: ['format.ts'],
          paths: ['src/format/format.js'],
          dependsOn: [],
        }],
      },
      {
        id: 'app',
        root: 'src/app',
        contract: 'Exports summary(a, b) using math and format',
        dependsOn: ['math', 'format'],
        sources: ['app.ts'],
        sourceLines: 6,
        planState: 'planned',
        tasks: [{
          id: 'app-impl',
          description: 'Port app.ts and tests',
          sources: ['app.ts'],
          paths: ['src/app/app.js', 'src/app/test.js'],
          dependsOn: [],
        }],
      },
    ],
  };

  const scenario: FakeCliScenario = {
    plan,
    planStep: {
      requireMcpSymbol: 'add',
      requireReadOnlyHooks: true,
      intermediateProse: 'Inspecting source graph and module seams before finalizing plan.',
    },
    scaffold: {
      result: { status: 'pass', summary: 'Scaffolded JS workspace', findings: [] },
      files: {
        'package.json': '{"name":"migrated-js","type":"module"}\n',
        'src/math/math.js': 'export function add() { return 0; }\n',
        'src/format/format.js': 'export function label() { return ""; }\n',
        'src/app/app.js': 'export function summary() { return ""; }\n',
        'src/app/test.js': 'process.exit(0);\n',
      },
    },
    tasks: {
      'math-impl': {
        result: { status: 'pass', summary: 'Ported math.ts', findings: [] },
        invalidRawOnce: 'not valid json',
        wrapInFenceWithProse: 'Completed math.ts port and verified exports.',
        requireSourceFile: 'math.ts',
        requireMcpSymbol: 'add',
        files: {
          'src/math/math.js': 'export function add(a, b) {\n  return a + b;\n}\n',
        },
      },
      'format-impl': {
        result: { status: 'pass', summary: 'Ported format.ts', findings: [] },
        files: {
          'src/format/format.js': 'export function label(name, value) {\n  return `${name}=${value}`;\n}\n',
        },
      },
      'app-impl': {
        result: { status: 'pass', summary: 'Ported app.ts with initial bug', findings: [] },
        files: {
          'src/app/app.js': [
            "import { add } from '../math/math.js';",
            "import { label } from '../format/format.js';",
            'export function summary(a, b) {',
            "  return label('sum', add(a, b) + 1);",
            '}',
          ].join('\n') + '\n',
          'src/app/test.js': [
            "import { summary } from './app.js';",
            "if (summary(4, 6) !== 'sum=10') {",
            "  console.error('CHECK_MISMATCH: expected sum=10');",
            '  process.exit(1);',
            '}',
          ].join('\n') + '\n',
        },
      },
    },
    repairs: [
      {
        matchDiagnostics: 'CHECK_MISMATCH',
        result: { status: 'pass', summary: 'Fixed off-by-one in summary', findings: [] },
        files: {
          'src/app/app.js': [
            "import { add } from '../math/math.js';",
            "import { label } from '../format/format.js';",
            'export function summary(a, b) {',
            "  return label('sum', add(a, b));",
            '}',
          ].join('\n') + '\n',
        },
      },
    ],
    reviews: {
      default: {
        result: { status: 'pass', summary: 'Verified parity', findings: [] },
        requireReadOnlyHooks: true,
      },
    },
  };

  return { plan, scenario };
}

function makeRustScenario(): FakeCliScenario {
  const plan: Plan = {
    architecture: 'Two-crate Cargo workspace (math, app).',
    skippedSources: [],
    skippedScopes: [],
    skippedSymbols: [],
    dependencyBreaks: [],
    units: [
      {
        id: 'math',
        root: 'crates/math',
        contract: 'Exports add and label helpers',
        dependsOn: [],
        sources: ['math.ts', 'format.ts'],
        sourceLines: 6,
        planState: 'planned',
        tasks: [{
          id: 'math-rs',
          description: 'Port math.ts and format.ts to crates/math',
          sources: ['math.ts', 'format.ts'],
          paths: ['crates/math/src/lib.rs'],
          dependsOn: [],
        }],
      },
      {
        id: 'app',
        root: 'crates/app',
        contract: 'Exports summary using math crate',
        dependsOn: ['math'],
        sources: ['app.ts'],
        sourceLines: 6,
        planState: 'planned',
        tasks: [{
          id: 'app-rs',
          description: 'Port app.ts to crates/app',
          sources: ['app.ts'],
          paths: ['crates/app/src/lib.rs'],
          dependsOn: [],
        }],
      },
    ],
  };

  return {
    plan,
    scaffold: {
      result: { status: 'pass', summary: 'Scaffolded Cargo workspace', findings: [] },
      files: {
        'Cargo.toml': '[workspace]\nmembers = ["crates/math", "crates/app"]\nresolver = "2"\n',
        'Cargo.lock': 'version = 3\n\n[[package]]\nname = "math"\nversion = "0.1.0"\n',
        'crates/math/Cargo.toml': '[package]\nname = "math"\nversion = "0.1.0"\nedition = "2021"\n',
        'crates/math/src/lib.rs': 'pub fn add(_a: i32, _b: i32) -> i32 { 0 }\npub fn label(_name: &str, _value: i32) -> String { String::new() }\n',
        'crates/app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nmath = { path = "../math" }\n',
        'crates/app/src/lib.rs': 'pub fn summary(_a: i32, _b: i32) -> String { String::new() }\n',
      },
    },
    tasks: {
      'math-rs': {
        result: { status: 'pass', summary: 'Implemented math crate', findings: [] },
        files: {
          'crates/math/src/lib.rs': [
            'pub fn add(a: i32, b: i32) -> i32 {',
            '    a + b',
            '}',
            '',
            'pub fn label(name: &str, value: i32) -> String {',
            '    format!("{name}={value}")',
            '}',
            '',
            '#[cfg(test)]',
            'mod tests {',
            '    use super::*;',
            '',
            '    #[test]',
            '    fn formats_sum() {',
            '        assert_eq!(label("sum", add(4, 6)), "sum=10");',
            '    }',
            '}',
          ].join('\n') + '\n',
        },
      },
      'app-rs': {
        result: { status: 'pass', summary: 'Implemented app crate', findings: [] },
        files: {
          'crates/app/src/lib.rs': [
            'pub fn summary(a: i32, b: i32) -> String {',
            '    math::label("sum", math::add(a, b))',
            '}',
            '',
            '#[cfg(test)]',
            'mod tests {',
            '    use super::*;',
            '',
            '    #[test]',
            '    fn computes_summary() {',
            '        assert_eq!(summary(4, 6), "sum=10");',
            '    }',
            '}',
          ].join('\n') + '\n',
        },
      },
    },
    reviews: {
      default: { result: { status: 'pass', summary: 'Rust parity verified', findings: [] } },
    },
  };
}

function makePythonScenario(): FakeCliScenario {
  const plan: Plan = {
    architecture: 'Two Python packages (pkg_math, pkg_app) with stdlib unittest.',
    skippedSources: [],
    skippedScopes: [],
    skippedSymbols: [],
    dependencyBreaks: [],
    units: [
      {
        id: 'pkg-math',
        root: 'pkg_math',
        contract: 'Exports add and label',
        dependsOn: [],
        sources: ['math.ts', 'format.ts'],
        sourceLines: 6,
        planState: 'planned',
        tasks: [{
          id: 'math-py',
          description: 'Port math.ts and format.ts to Python',
          sources: ['math.ts', 'format.ts'],
          paths: ['pkg_math/ops.py', 'pkg_math/test_ops.py'],
          dependsOn: [],
        }],
      },
      {
        id: 'pkg-app',
        root: 'pkg_app',
        contract: 'Exports summary using pkg_math',
        dependsOn: ['pkg-math'],
        sources: ['app.ts'],
        sourceLines: 6,
        planState: 'planned',
        tasks: [{
          id: 'app-py',
          description: 'Port app.ts to Python',
          sources: ['app.ts'],
          paths: ['pkg_app/main.py', 'pkg_app/test_main.py'],
          dependsOn: [],
        }],
      },
    ],
  };

  return {
    plan,
    scaffold: {
      result: { status: 'pass', summary: 'Scaffolded Python packages', findings: [] },
      files: {
        'pyproject.toml': '[project]\nname = "migrated-py"\nversion = "0.1.0"\ndependencies = []\n',
        'pkg_math/__init__.py': '',
        'pkg_math/ops.py': 'def add(a: int, b: int) -> int:\n    return 0\n\ndef label(name: str, value: int) -> str:\n    return ""\n',
        'pkg_app/__init__.py': '',
        'pkg_app/main.py': 'def summary(a: int, b: int) -> str:\n    return ""\n',
      },
    },
    tasks: {
      'math-py': {
        result: { status: 'pass', summary: 'Implemented pkg_math', findings: [] },
        files: {
          'pkg_math/ops.py': 'def add(a: int, b: int) -> int:\n    return a + b\n\ndef label(name: str, value: int) -> str:\n    return f"{name}={value}"\n',
          'pkg_math/test_ops.py': [
            'import unittest',
            'from pkg_math.ops import add, label',
            '',
            'class TestOps(unittest.TestCase):',
            '    def test_ops(self):',
            '        self.assertEqual(label("sum", add(4, 6)), "sum=10")',
          ].join('\n') + '\n',
        },
      },
      'app-py': {
        result: { status: 'pass', summary: 'Implemented pkg_app', findings: [] },
        files: {
          'pkg_app/main.py': [
            'from pkg_math.ops import add, label',
            '',
            'def summary(a: int, b: int) -> str:',
            '    return label("sum", add(a, b))',
          ].join('\n') + '\n',
          'pkg_app/test_main.py': [
            'import unittest',
            'from pkg_app.main import summary',
            '',
            'class TestMain(unittest.TestCase):',
            '    def test_summary(self):',
            '        self.assertEqual(summary(4, 6), "sum=10")',
          ].join('\n') + '\n',
        },
      },
    },
    reviews: {
      default: { result: { status: 'pass', summary: 'Python parity verified', findings: [] } },
    },
  };
}

function jsSpec(root: string, sourceDir: string, suffix: string, agents: Record<string, unknown>): Spec {
  return parseConfig({
    name: 'e2e-ts-to-js',
    stateDir: join(root, `state-${suffix}`),
    source: {
      path: sourceDir,
      languages: ['typescript'],
      entryPoints: ['app.ts'],
      assets: [
        { path: 'oracle.mjs', role: 'reference' },
        { path: 'package.json', role: 'reference' },
        { path: 'tsconfig.json', role: 'reference' },
      ],
    },
    target: {
      path: join(root, `target-${suffix}`),
      language: 'javascript',
      commands: {
        build: 'node --check src/app/app.js',
        test: 'node src/app/test.js',
      },
      oracle: {
        command: preservesPosixMode()
          ? 'node "$RAA_SOURCE_PATH/oracle.mjs"'
          : 'node "%RAA_SOURCE_PATH%\\oracle.mjs"',
      },
    },
    checks: { lint: 'off', review: 'unit', offline: true },
    budgets: { maxRepairAttempts: 2 },
    policy: { allowExternalDependencies: false },
    agents,
  }, root);
}

describe('end-to-end real-subsystem migrations', () => {
  it('runs preflight, real Lore indexing, real Git, confined fake-CLI dispatch, repair, undo/resume, export, and full recorded replay', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-e2e-js-'));
    try {
      const sourceDir = join(root, 'source');
      const replayDir = join(root, 'replay');
      await writeTsSourceFixture(sourceDir);
      const { scenario } = makeJsScenario();
      const cliCommand = await createFakeCliAgent(join(root, 'fake-cli'), scenario, 'antigravity');

      const liveSpec = jsSpec(root, sourceDir, 'cli', {
        runtime: 'antigravity',
        cliCommand,
        concurrency: 1,
        schemaRetries: 1,
        models: { default: { model: 'fake-antigravity-model' } },
      });

      const signal = new AbortController().signal;
      const health = await preflight(liveSpec, false, signal);
      expect(health.ok).toBe(true);
      expect(health.files).toBe(3);

      const dryRun = await preview(liveSpec, 'run', 'final', { signal });
      expect(dryRun.selectedFiles).toBe(3);

      const recorded = createRecordingDispatch(liveSpec, createDispatch(liveSpec), replayDir);
      const head = await migrate(liveSpec, 'run', 'final', signal, { dispatch: recorded.dispatch });
      expect(head.name).toBe('final');
      expect(recorded.recordedHashes.length).toBeGreaterThanOrEqual(8);

      const clusterGraph = readLoreClusterGraph(lorePathForRun(database(liveSpec)));
      expect(clusterGraph).not.toBeNull();
      expect(clusterGraph!.clusters.map(c => c.id).sort()).toEqual(['app.ts', 'format.ts', 'math.ts']);
      expect(clusterGraph!.edges.length).toBeGreaterThanOrEqual(2);

      const facts = queryRun(database(liveSpec), readFacts)!;
      expect(facts.run.status).toBe('completed');
      expect(facts.units.every(u => u.status === 'done')).toBe(true);
      expect(facts.attempts.some(a => a.kind === 'repair' && a.status === 'passed')).toBe(true);
      const mathAttempt = facts.attempts.find(a => a.kind === 'task' && a.taskId === 'math-impl')!;
      const formatAttempt = facts.attempts.find(a => a.kind === 'task' && a.taskId === 'format-impl')!;
      expect(mathAttempt.inputTokens).toBe(240);
      expect(mathAttempt.outputTokens).toBe(90);
      expect(mathAttempt.cost).toBeCloseTo(0.004);
      expect(formatAttempt.inputTokens).toBe(120);

      await deliver(liveSpec, 'head', 'refs/heads/migrated', undefined, signal);
      const exported = await listExportedFiles(liveSpec.target.path, 'refs/heads/migrated');
      expect(exported).toEqual([
        'package.json',
        'src/app/app.js',
        'src/app/test.js',
        'src/format/format.js',
        'src/math/math.js',
      ]);

      const undone = await undo(liveSpec, 'unit:math', signal);
      expect(undone.invalidatedUnits).toEqual(['math', 'app']);
      expect(undone.preservedUnits).toEqual(['format']);

      const resumed = await migrate(liveSpec, 'resume', 'final', signal);
      expect(resumed.name).toBe('final');

      const replayFiles = await readdir(replayDir);
      expect(replayFiles.every(name => name.endsWith('.json'))).toBe(true);

      const replaySpec = jsSpec(root, sourceDir, 'replay', {
        runtime: 'replay',
        replayDir,
        concurrency: 1,
        models: { default: { model: 'fake-antigravity-model' } },
      });

      const replayHealth = await preflight(replaySpec, false, signal);
      expect(replayHealth.ok).toBe(true);

      const replayedHead = await migrate(replaySpec, 'run', 'final', signal);
      expect(replayedHead.name).toBe('final');

      const replayedFacts = queryRun(database(replaySpec), readFacts)!;
      expect(replayedFacts.run.status).toBe('completed');
      expect(replayedFacts.attempts.some(a => a.kind === 'repair' && a.status === 'passed')).toBe(true);
      expect(replayedFacts.totals.inputTokens).toBeGreaterThan(0);
      expect(replayedFacts.totals.calls).toBeGreaterThanOrEqual(8);

      await deliver(replaySpec, 'head', 'refs/heads/replayed', undefined, signal);
      expect(await listExportedFiles(replaySpec.target.path, 'refs/heads/replayed')).toEqual(exported);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('completes a full TypeScript-to-Rust migration with real Lore, Git, Rust pack checks, formatting, reconciliation, and replay', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-e2e-rust-'));
    try {
      const sourceDir = join(root, 'source');
      const replayDir = join(root, 'replay');
      await writeTsSourceFixture(sourceDir);
      const cliCommand = await createFakeCliAgent(join(root, 'fake-cli'), makeRustScenario(), 'antigravity');
      const signal = new AbortController().signal;

      const makeRustSpec = (suffix: string, agents: Record<string, unknown>) => parseConfig({
        name: 'e2e-ts-to-rust',
        stateDir: join(root, `state-${suffix}`),
        source: {
          path: sourceDir,
          languages: ['typescript'],
          entryPoints: ['app.ts'],
          assets: [
            { path: 'oracle.mjs', role: 'reference' },
            { path: 'package.json', role: 'reference' },
            { path: 'tsconfig.json', role: 'reference' },
          ],
        },
        target: {
          path: join(root, `target-${suffix}`),
          language: 'rust',
        },
        checks: { lint: 'hard', autoFormat: true, review: 'unit', offline: true },
        policy: { allowExternalDependencies: false },
        agents,
      }, root);

      const cliSpec = makeRustSpec('cli', {
        runtime: 'antigravity',
        cliCommand,
        concurrency: 1,
        models: { default: { model: 'fake-antigravity-model' } },
      });
      const recorded = createRecordingDispatch(cliSpec, createDispatch(cliSpec), replayDir);
      const cliHead = await migrate(cliSpec, 'run', 'final', signal, { dispatch: recorded.dispatch });
      expect(cliHead.name).toBe('final');

      const replaySpec = makeRustSpec('replay', {
        runtime: 'replay',
        replayDir,
        concurrency: 1,
        models: { default: { model: 'fake-antigravity-model' } },
      });
      const replayHead = await migrate(replaySpec, 'run', 'final', signal);
      expect(replayHead.name).toBe('final');

      await deliver(replaySpec, 'head', 'refs/heads/rust-migrated', undefined, signal);
      const exported = await listExportedFiles(replaySpec.target.path, 'refs/heads/rust-migrated');
      expect(exported).toEqual([
        'Cargo.lock',
        'Cargo.toml',
        'crates/app/Cargo.toml',
        'crates/app/src/lib.rs',
        'crates/math/Cargo.toml',
        'crates/math/src/lib.rs',
      ]);
      expect(exported.some(file => file.startsWith('target/'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('completes a full TypeScript-to-Python migration with real Lore, Git, Python pack checks, and replay', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-e2e-py-'));
    try {
      const sourceDir = join(root, 'source');
      const replayDir = join(root, 'replay');
      await writeTsSourceFixture(sourceDir);
      const cliCommand = await createFakeCliAgent(join(root, 'fake-cli'), makePythonScenario(), 'antigravity');
      const signal = new AbortController().signal;

      const makePythonSpec = (suffix: string, agents: Record<string, unknown>) => parseConfig({
        name: 'e2e-ts-to-python',
        stateDir: join(root, `state-${suffix}`),
        source: {
          path: sourceDir,
          languages: ['typescript'],
          entryPoints: ['app.ts'],
          assets: [
            { path: 'oracle.mjs', role: 'reference' },
            { path: 'package.json', role: 'reference' },
            { path: 'tsconfig.json', role: 'reference' },
          ],
        },
        target: {
          path: join(root, `target-${suffix}`),
          language: 'python',
          commands: {
            test: {
              workspace: `${pythonBin} -m unittest discover`,
              unit: `${pythonBin} -m unittest discover -s {unitPath}`,
            },
          },
        },
        checks: { lint: 'off', review: 'unit', offline: true },
        policy: { allowExternalDependencies: false },
        agents,
      }, root);

      const cliSpec = makePythonSpec('cli', {
        runtime: 'antigravity',
        cliCommand,
        concurrency: 1,
        models: { default: { model: 'fake-antigravity-model' } },
      });
      const recorded = createRecordingDispatch(cliSpec, createDispatch(cliSpec), replayDir);
      const cliHead = await migrate(cliSpec, 'run', 'final', signal, { dispatch: recorded.dispatch });
      expect(cliHead.name).toBe('final');

      const replaySpec = makePythonSpec('replay', {
        runtime: 'replay',
        replayDir,
        concurrency: 1,
        models: { default: { model: 'fake-antigravity-model' } },
      });
      const replayHead = await migrate(replaySpec, 'run', 'final', signal);
      expect(replayHead.name).toBe('final');

      await deliver(replaySpec, 'head', 'refs/heads/python-migrated', undefined, signal);
      const exported = await listExportedFiles(replaySpec.target.path, 'refs/heads/python-migrated');
      expect(exported).toEqual([
        'pkg_app/__init__.py',
        'pkg_app/main.py',
        'pkg_app/test_main.py',
        'pkg_math/__init__.py',
        'pkg_math/ops.py',
        'pkg_math/test_ops.py',
        'pyproject.toml',
      ]);
      expect(exported.some(file => file.includes('__pycache__'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs concurrent units with real Git, resolves real merge/replay conflict, reads spilled attachments, and supports rewind', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-e2e-concurrent-'));
    try {
      const sourceDir = join(root, 'source');
      await writeTsSourceFixture(sourceDir);
      const basePlan = makeJsScenario().plan;
      const plan: Plan = {
        ...basePlan,
        architecture: `${basePlan.architecture}\n${'A'.repeat(70 * 1024)}`,
      };

      const scenario: FakeCliScenario = {
        plan,
        scaffold: {
          result: { status: 'pass', summary: 'Scaffolded JS workspace', findings: [] },
          requireAttachment: true,
          files: {
            'package.json': '{"name":"concurrent-js","type":"module"}\n',
            'src/registry.js': 'export const registered = [];\n',
            'src/math/math.js': 'export function add() { return 0; }\n',
            'src/format/format.js': 'export function label() { return ""; }\n',
            'src/app/app.js': 'export function summary() { return ""; }\n',
            'src/app/test.js': 'process.exit(0);\n',
          },
        },
        tasks: {
          'math-impl': {
            result: { status: 'pass', summary: 'Ported math.ts', findings: [] },
            requireAttachment: true,
            files: {
              'src/math/math.js': 'export function add(a, b) {\n  return a + b;\n}\n',
              'src/registry.js': 'export const registered = ["math"];\n',
            },
          },
          'format-impl': {
            result: { status: 'pass', summary: 'Ported format.ts', findings: [] },
            files: {
              'src/format/format.js': 'export function label(name, value) {\n  return `${name}=${value}`;\n}\n',
              'src/registry.js': 'export const registered = ["format"];\n',
            },
          },
          'app-impl': {
            result: { status: 'pass', summary: 'Ported app.ts', findings: [] },
            files: {
              'src/app/app.js': [
                "import { add } from '../math/math.js';",
                "import { label } from '../format/format.js';",
                'export function summary(a, b) {',
                "  return label('sum', add(a, b));",
                '}',
              ].join('\n') + '\n',
              'src/app/test.js': [
                "import { registered } from '../registry.js';",
                "import { summary } from './app.js';",
                "if (registered.includes('needs-repair')) {",
                "  console.error('NEEDS_REPAIR_MARKER');",
                '  process.exit(1);',
                '}',
                "if (summary(4, 6) !== 'sum=10') {",
                "  console.error('ORACLE_BAD');",
                '  process.exit(1);',
                '}',
              ].join('\n') + '\n',
            },
          },
        },
        conflicts: [
          {
            matchFile: 'src/registry.js',
            result: { status: 'pass', summary: 'Resolved registry conflict', findings: [] },
            files: {
              'src/registry.js': 'export const registered = ["math", "format", "needs-repair"];\n',
            },
          },
        ],
        repairs: [
          {
            matchDiagnostics: 'NEEDS_REPAIR_MARKER',
            requireAttachment: true,
            result: { status: 'pass', summary: 'Removed needs-repair marker', findings: [] },
            files: {
              'src/registry.js': 'export const registered = ["math", "format"];\n',
            },
          },
        ],
        reviews: {
          default: { result: { status: 'pass', summary: 'OK', findings: [] } },
        },
      };

      const cliCommand = await createFakeCliAgent(join(root, 'fake-cli'), scenario, 'antigravity');
      const spec = jsSpec(root, sourceDir, 'concurrent', {
        runtime: 'antigravity',
        cliCommand,
        concurrency: 2,
        models: { default: { model: 'fake-antigravity-model' } },
      });

      const signal = new AbortController().signal;
      const first = await migrate(spec, 'run', 'final', signal);
      expect(first.name).toBe('final');

      const factsBefore = queryRun(database(spec), readFacts)!;
      const skeletonCommit = factsBefore.checkpoints.find(cp => cp.name === 'skeleton')!.commit;
      const firstMergedLeaf = factsBefore.units.find(
        u => (u.id === 'math' || u.id === 'format') && u.baseCommit === skeletonCommit,
      ) ?? factsBefore.units.find(u => u.id === 'math')!;

      const undone = await undo(spec, `unit:${firstMergedLeaf.id}`, signal);
      expect(undone.invalidatedUnits).toContain(firstMergedLeaf.id);
      expect(undone.invalidatedUnits).toContain('app');

      const resumed = await migrate(spec, 'resume', 'final', signal);
      expect(resumed.name).toBe('final');
      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.run.status).toBe('completed');
      expect(facts.attempts.some(a => a.kind === 'conflict' && a.status === 'passed')).toBe(true);
      expect(facts.attempts.some(a => a.kind === 'repair' && a.status === 'passed')).toBe(true);

      const rewound = await rewind(spec, 'skeleton', signal);
      expect(rewound.target).toBe('skeleton');
      expect(queryRun(database(spec), readFacts)!.run.status).toBe('scaffolded');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects read-only role writes and protected-path overlaps in replay mode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-replay-guard-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const replayDir = join(root, 'replay');
      const workDir = join(root, 'worktree');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(targetDir, { recursive: true });
      await mkdir(replayDir, { recursive: true });
      await mkdir(workDir, { recursive: true });

      const spec = parseConfig({
        name: 'replay-guard',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: { path: targetDir, language: 'javascript' },
        agents: { runtime: 'replay', replayDir },
      }, root);

      const assignment = {
        role: 'reviewer' as const,
        job: 'review' as const,
        workId: 'unit:math:review:1',
        attempt: 1,
        architecture: 'arch',
        scope: ['src/math'],
        guidance: [],
      };
      const built = buildPrompt(spec, assignment);
      await writeFile(
        join(replayDir, `${built.promptHash}.json`),
        JSON.stringify({
          result: { status: 'pass', summary: 'Tried to write', findings: [] },
          files: { 'src/math/hack.js': 'export const bad = true;\n' },
        }),
        'utf8',
      );

      const dispatch = createDispatch(spec);
      const accounting = {
        start: () => 'inv-1',
        finish: () => undefined,
      };
      await expect(
        dispatch(assignment, { cwd: workDir, sourceRoot: sourceDir, signal: new AbortController().signal }, accounting),
      ).rejects.toThrow(/Read-only role reviewer cannot write replay files/);

      await expect(
        applyReplay(
          { cwd: sourceDir, sourceRoot: sourceDir, signal: new AbortController().signal },
          spec,
          { 'leak.js': 'nope' },
        ),
      ).rejects.toThrow(/Replay workspace overlaps protected inputs/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
