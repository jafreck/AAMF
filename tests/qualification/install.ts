import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkExport } from './oracle.ts';

const project = resolve(import.meta.dirname, '../..');
const read = (file: string) => JSON.parse(readFileSync(join(project, file), 'utf8'));

export function install() {
  const root = mkdtempSync(resolve('.aamf-install-'));
  const dispose = () => rmSync(root, { recursive: true, force: true });
  try {
    const pack = execFileSync('npm', ['pack', '--offline', '--json', '--pack-destination', root],
      { cwd: project, encoding: 'utf8' });
    const [artifact] = JSON.parse(pack);
    const { name, version, dependencies, bin } = read('package.json');
    const { packages } = read('package-lock.json');
    assert.deepEqual(bin, { aamf: 'dist/index.js' });
    assert.deepEqual(packages[''].dependencies, dependencies);
    const files: string[] = artifact.files.map(({ path }: { path: string }) => path);
    const required = [
      bin.aamf, 'dist/backend.js', 'dist/backend.d.ts', 'package.json', 'README.md', 'LICENSE', 'verification.md',
      'examples/weekday/migration.config.json',
      ...['weekday.ts', 'oracle.mjs', 'package.json', 'tsconfig.json'].map(file => `examples/weekday/source/${file}`),
    ];
    for (const file of required) assert(files.includes(file), `Missing packaged file ${file}`);
    for (const file of files) assert(required.includes(file) || /^dist\/.+\.(?:js|d\.ts)$/.test(file), `Unexpected file ${file}`);
    for (const file of files.filter(file => file.endsWith('.d.ts'))) {
      assert(files.includes(file.slice(0, -5) + '.js'), `Missing JavaScript for packaged declaration ${file}`);
    }
    const resolved = `file:${artifact.filename}`;
    const consumer = { name: 'standalone', version: '1.0.0', dependencies: { [name]: resolved } };
    packages[''] = consumer;
    packages[`node_modules/${name}`] = { version, resolved, integrity: artifact.integrity, dependencies, bin };
    writeFileSync(join(root, 'package.json'), JSON.stringify(consumer));
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }));
    execFileSync('npm', ['ci', '--offline', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: root });
    const modules = join(root, 'node_modules');
    const executable = join(modules, '.bin', process.platform === 'win32' ? 'aamf.cmd' : 'aamf');
    if (process.platform !== 'win32') {
      assert.equal(realpathSync(executable), join(modules, name, bin.aamf));
    }
    for (const dev of ['vitest', 'oxlint', '@vitest/coverage-v8']) assert(!existsSync(join(modules, dev)));

    // Reject module resolution outside the install even when CI runs inside another node_modules hierarchy.
    const guard = join(root, 'isolate.mjs');
    writeFileSync(guard, `import { registerHooks } from 'node:module';
import { realpathSync } from 'node:fs';
const allowed = new URL('./', import.meta.url).href;
if (process.argv[1] && realpathSync(process.argv[1]) === ${JSON.stringify(realpathSync(executable))}) registerHooks({ resolve(specifier, context, next) {
  const result = next(specifier, context);
  if (result.url.startsWith('file:') && !result.url.startsWith(allowed)) {
    throw new Error('External module: ' + result.url);
  }
  return result;
} });`);
    const env = {
      PATH: [dirname(process.execPath), join(modules, '.bin'),
        ...(process.env.PATH ?? '').split(delimiter).filter(path => path && !path.includes('node_modules'))].join(delimiter),
      HOME: root, NODE_OPTIONS: `--import=${pathToFileURL(guard).href}`, npm_config_offline: 'true',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', CI: '1',
    };
    return { root, executable, env, integrity: artifact.integrity as string, [Symbol.dispose]: dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

export function deliver(cwd: string, cli: (...args: string[]) => string) {
  cli('export', 'refs/heads/qualified', '--from', 'safe:final');
  const checkout = join(cwd, 'checkout');
  execFileSync('git', ['clone', '--quiet', '--no-local', '--branch', 'qualified', join(cwd, 'target'), checkout]);
  checkExport(checkout);
  return execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}
