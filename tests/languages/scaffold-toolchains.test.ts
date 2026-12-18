import { execFile, spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, type TestContext } from 'vitest';
import { listBuiltInLanguageIds, resolveTargetLanguagePack, scaffoldGeneric } from '../../src/languages/index.js';
import { Logger } from '../../src/logging/logger.js';
import type { CompilationUnitSpec } from '../../src/spec/contracts.js';

const exec = promisify(execFile);
const compilerBin = fileURLToPath(new URL('../../node_modules/.bin/', import.meta.url));
const projectName = 'scaffold-demo';
const layouts = ['single', 'workspace'] as const;
type Layout = typeof layouts[number];

const plans: Record<Layout, CompilationUnitSpec[]> = {
  single: [{ id: 'app', name: 'Application', targetPath: '.', sourceFiles: ['app.c'], dependsOn: [] }],
  workspace: [
    { id: 'app', name: 'Application', targetPath: 'services/app', sourceFiles: ['app.c'], dependsOn: ['core'] },
    { id: 'core', name: 'Core', targetPath: 'packages/core', sourceFiles: ['core.c', 'core.h'], dependsOn: [] },
  ],
};

function requireTool(context: TestContext, command: string, version: string) {
  const result = spawnSync(command, [version], { encoding: 'utf8', timeout: 5000 });
  if (result.error && 'code' in result.error && result.error.code === 'ENOENT' && !process.env['CI']) {
    context.skip(true, `${command} is required for this scaffold test`);
  }
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
  return result.stdout;
}

async function scaffoldFixture(language: string, layout: Layout, targetFramework?: string) {
  const scratch = await mkdtemp(join(tmpdir(), 'aamf-scaffold-'));
  const root = join(scratch, 'project');
  await mkdir(root);
  const logger = new Logger({ logDir: join(scratch, 'logs'), level: 'error', console: false });
  const pack = resolveTargetLanguagePack(language);
  const units = plans[layout];
  const scaffold = async () => {
    if (!pack.scaffold) throw new Error(`Missing scaffolder for ${language}`);
    await pack.scaffold(
      { outputPath: root, targetLanguage: language, projectName, targetFramework, compilationUnits: units },
      { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 }, logger,
    );
  };
  return {
    root, scratch, units, pack, scaffold,
    async run(command: string, args: string[], cwd = root, extraEnv: NodeJS.ProcessEnv = {}) {
      try {
        return (await exec(command, args, {
          cwd, timeout: 45_000, env: { ...process.env, ...extraEnv },
        })).stdout.trim();
      } catch (error) {
        throw new Error(`${command} ${args.join(' ')} failed: ${String(error)}`, { cause: error });
      }
    },
    async write(path: string, bytes: string) {
      const file = join(root, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, bytes);
    },
    async close() {
      await logger.flush();
      await rm(scratch, { recursive: true, force: true });
    },
  };
}

type Fixture = Awaited<ReturnType<typeof scaffoldFixture>>;
const appPath = (layout: Layout, file: string) => layout === 'single' ? file : `services/app/${file}`;
const node = process.execPath;

async function verifyNode(h: Fixture, layout: Layout, ts: boolean) {
  const env = {
    PATH: `${compilerBin}${delimiter}${process.env['PATH'] ?? ''}`,
    npm_config_cache: join(h.scratch, 'npm-cache'),
  };
  if (layout === 'workspace') {
    await h.run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false'], h.root, env);
  }
  await h.run('npm', ['run', 'build'], h.root, env);
  const ext = ts ? 'ts' : 'js';
  const app = appPath(layout, `src/index.${ext}`);
  if (layout === 'workspace') await h.write(`packages/core/src/index.${ext}`, 'export const core = 40;\n');
  const source = layout === 'single'
    ? 'export const answer = 42;\n'
    : `import { core } from '@${projectName}/core';\nexport const answer = core + 2;\n`;
  await h.write(app, source);
  await h.scaffold();
  await h.run('npm', ['run', 'build'], h.root, env);
  const entry = appPath(layout, ts ? 'dist/index.js' : 'src/index.js');
  expect(await h.run(node, ['--input-type=module', '--eval', `import { answer } from './${entry}'; console.log(answer);`])).toBe('42');
}

async function verifyRust(h: Fixture, layout: Layout) {
  const env = { CARGO_HOME: join(h.scratch, 'cargo-home'), CARGO_TARGET_DIR: join(h.scratch, 'cargo-target'), RUSTUP_AUTO_INSTALL: '0' };
  const args = ['test', '--offline', '--quiet', '--workspace'];
  await h.run('cargo', args, h.root, env);
  if (layout === 'workspace') {
    await h.write('packages/core/src/lib.rs', 'pub fn value() -> u32 { 40 }\n');
    await h.write('services/app/src/lib.rs', 'pub fn answer() -> u32 { core::value() + 2 }\n');
  } else {
    await h.write('src/lib.rs', 'pub fn answer() -> u32 { 42 }\n');
  }
  await h.write(appPath(layout, 'tests/consumer.rs'), `
#[test]
fn supplies_expected_value() { assert_eq!(${layout === 'single' ? 'scaffold_demo' : 'app'}::answer(), 42); }
`);
  expect(await h.run('cargo', args, h.root, env)).toMatch(/1 passed/);
}

async function verifyGo(h: Fixture, layout: Layout) {
  const env = { GOWORK: 'off', GOPROXY: 'off', GOSUMDB: 'off', GOTOOLCHAIN: 'local' };
  expect(await h.run('go', ['list', '-m'], h.root, env)).toBe(projectName);
  if (layout === 'workspace') await h.write('packages/core/core.go', 'package core\n\nfunc Value() int { return 40 }\n');
  await h.write(appPath(layout, 'app.go'), `
package app
${layout === 'workspace' ? `import "${projectName}/packages/core"` : ''}
func Answer() int { return ${layout === 'single' ? '42' : 'core.Value() + 2'} }
`);
  await h.write(appPath(layout, 'app_test.go'), `
package app
import "testing"
func TestConsumer(t *testing.T) {
  if got := Answer(); got != 42 { t.Fatal(got) }
}
`);
  await h.run('go', ['build', './...'], h.root, env);
  const results = (await h.run('go', ['test', '-v', './...'], h.root, env)).split('\n');
  expect(results).toContainEqual(expect.stringMatching(/^--- PASS: TestConsumer\b/));
}

async function verifyPython(h: Fixture, layout: Layout) {
  const env = { PYTHONPATH: '', PYTHONNOUSERSITE: '1' };
  expect(await h.run('python3', ['-B', '-c', `
from pathlib import Path
import tomllib
with Path("pyproject.toml").open("rb") as file:
    config = tomllib.load(file)
print(config["project"]["name"])
assert config["project"]["dependencies"] == []
assert config["build-system"]["build-backend"] == "setuptools.build_meta"
`], h.root, env)).toBe(projectName);
  if (layout === 'workspace') {
    await h.write('packages/core/detail/value.py', 'value = 40\n');
    await h.write('unowned/fixture.py', 'raise AssertionError("not a deliverable")\n');
    expect(await h.run('python3', ['-B', '-c', 'from packages import core; print(core.__doc__)'], h.root, env)).toBe('Core.');
  }
  await h.write(appPath(layout, 'consumer.py'), layout === 'single'
    ? 'answer = 40 + 2\n'
    : 'from packages.core.detail.value import value\nanswer = value + 2\n');
  const module = layout === 'single' ? 'consumer' : 'services.app.consumer';
  const wheelDir = join(h.scratch, 'wheel');
  await h.run('python3', ['-B', '-c', `
from setuptools.build_meta import build_wheel
import sys
build_wheel(sys.argv[1])
`, wheelDir], h.root, env);
  const wheels = await readdir(wheelDir);
  expect(wheels).toEqual([expect.stringMatching(/^scaffold_demo-.+\.whl$/)]);
  expect(await h.run('python3', ['-I', '-B', '-c', `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as wheel:
    assert not any(name.startswith("unowned/") for name in wheel.namelist())
    wheel.extractall("installed")
sys.path.insert(0, "installed")
from ${module} import answer
print(answer)
`, join(wheelDir, wheels[0]!)], h.scratch, env)).toBe('42');
}

async function verifyCSharp(h: Fixture, layout: Layout, framework: string) {
  const appName = layout === 'single' ? projectName : 'app';
  const project = appPath(layout, `${appName}.csproj`);
  const config = join(h.scratch, 'NuGet.Config');
  await writeFile(config, '<configuration><packageSources><clear /></packageSources></configuration>\n');
  const env = { DOTNET_CLI_HOME: join(h.scratch, 'dotnet-home'), DOTNET_NOLOGO: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1' };
  const buildOptions = ['--nologo', `-p:RestoreConfigFile=${config}`];
  await h.run('dotnet', ['build', ...buildOptions], h.root, env);
  await access(join(h.root, appPath(layout, `bin/Debug/${framework}/${appName}.dll`)));
  if (layout === 'workspace') await h.write('packages/core/Core.cs', 'public static class Core { public static int Value => 40; }\n');
  await h.write(appPath(layout, 'App.cs'), `public static class App { public static int Answer => ${layout === 'single' ? '40' : 'Core.Value'} + 2; }\n`);
  await h.run('dotnet', ['build', ...buildOptions], h.root, env);
  const runner = join(h.scratch, 'runner');
  await mkdir(runner);
  await writeFile(join(runner, 'Runner.csproj'), `
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>${framework}</TargetFramework><OutputType>Exe</OutputType></PropertyGroup>
  <ItemGroup><ProjectReference Include="../project/${project}" /></ItemGroup>
</Project>
`);
  await writeFile(join(runner, 'Program.cs'), 'System.Console.WriteLine(App.Answer);\n');
  await h.run('dotnet', ['build', 'Runner.csproj', ...buildOptions], runner, env);
  expect(await h.run('dotnet', [join(runner, 'bin', 'Debug', framework, 'Runner.dll')], runner, env)).toBe('42');
}

const dedicated = {
  rust: { tool: 'cargo', version: '--version', verify: verifyRust },
  csharp: { tool: 'dotnet', version: '--list-sdks', verify: verifyCSharp },
  go: { tool: 'go', version: 'version', verify: verifyGo },
  python: { tool: 'python3', version: '--version', verify: verifyPython },
  javascript: { tool: 'npm', version: '--version', verify: (h: Fixture, layout: Layout) => verifyNode(h, layout, false) },
  typescript: { tool: 'npm', version: '--version', verify: (h: Fixture, layout: Layout) => verifyNode(h, layout, true) },
};

for (const [language, { tool, version, verify }] of Object.entries(dedicated)) {
  for (const layout of layouts) {
    it(`builds and exercises the ${language} ${layout} scaffold`, async context => {
      const installed = requireTool(context, tool, version);
      if (language === 'python') {
        const backend = spawnSync(tool, ['-c', 'import setuptools.command.bdist_wheel'], { encoding: 'utf8', timeout: 5000 });
        if (backend.status !== 0 && !process.env['CI'] && backend.stderr?.includes('ModuleNotFoundError')) {
          context.skip(true, 'Python with setuptools 70.1+ is required for this scaffold test');
        }
        expect(backend.status, backend.error?.message ?? backend.stderr).toBe(0);
      }
      const framework = 'net10.0';
      if (language === 'csharp' && !/^10\.0\./m.test(installed) && !process.env['CI']) {
        context.skip(true, '.NET 10 SDK is required for this scaffold test');
      }
      const h = await scaffoldFixture(language, layout, language === 'csharp' ? framework : undefined);
      try {
        expect(h.pack.scaffold).not.toBe(scaffoldGeneric);
        await h.scaffold();
        await verify(h, layout, framework);
      } finally { await h.close(); }
    }, 90_000);
  }
}

const genericIds = listBuiltInLanguageIds().filter(id => !Object.hasOwn(dedicated, id));
for (const language of genericIds) {
  it(`scaffolds the ${language} generic layout without promising a build system`, async () => {
    const h = await scaffoldFixture(language, 'workspace');
    const single = await scaffoldFixture(language, 'single');
    try {
      await h.scaffold();
      expect((await readdir(h.root)).sort()).toEqual(['packages', 'services']);
      expect(await readdir(join(h.root, 'packages'))).toEqual(['core']);
      expect(await readdir(join(h.root, 'services'))).toEqual(['app']);
      for (const unit of h.units) expect(await readdir(join(h.root, unit.targetPath))).toEqual(['README.md']);
      const app = join(h.root, 'services/app/README.md');
      expect(await readFile(app, 'utf8')).toMatch(/# Application\n[\s\S]*`app`[\s\S]*## Dependencies\n\n- core\n[\s\S]*1 source file/);
      expect(await readFile(join(h.root, 'packages/core/README.md'), 'utf8')).toMatch(/# Core\n[\s\S]*`core`[\s\S]*## Dependencies\n\nNone\n[\s\S]*2 source file/);
      await writeFile(app, 'Operator content\n');
      await h.scaffold();
      expect(await readFile(app, 'utf8')).toBe('Operator content\n');

      await single.scaffold();
      expect(await readdir(single.root)).toEqual(['README.md']);
      expect(await readFile(join(single.root, 'README.md'), 'utf8')).toMatch(/`app`[\s\S]*## Dependencies\n\nNone/);
    } finally { await Promise.all([h.close(), single.close()]); }
  });
}
