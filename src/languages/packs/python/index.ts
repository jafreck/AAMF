import { definePack } from '../shared.ts';
import { pythonManifest } from './manifest.ts';
import { extractPythonModules, installedPythonModules } from './modules.ts';
import { pytestReporter } from './reporter.ts';

export const pythonPack = definePack({
  id: 'python',
  extensions: 'py pyi pyw',
  aliases: 'py python3',
  moduleEntryNames: ['__init__.py'],
  lockfiles: ['poetry.lock', 'uv.lock', 'Pipfile.lock'],
  testPatterns: ['**/test_*.py', '**/*_test.py'],
  gitignore: ['__pycache__/', '.pytest_cache/'],
  manifest: pythonManifest,
  testReporters: [pytestReporter],
  indexing: {
    scip: 'scip-python',
    metadataFiles: ['pyproject.toml', 'setup.cfg', 'setup.py', 'pyrightconfig.json'],
  },
  toolchain: {
    interpreters: ['python'],
    scriptExtensions: ['.py'],
    extractModules: extractPythonModules,
    fingerprintModules: installedPythonModules,
  },
  environment: {
    cacheEnv: { PIP_CACHE_DIR: 'pip' },
    offlineEnv: { PIP_NO_INDEX: '1' },
  },
  commands: {
    build: 'python3 -m compileall -q .',
    test: 'python3 -m pytest',
    testRunner: 'pytest',
    unitBuild: 'python3 -m compileall -q "$AAMF_UNIT_PATH"',
    unitTest: 'python3 -m pytest "$AAMF_UNIT_PATH" --junitxml="$AAMF_TEST_REPORT_DIR/tests.xml"',
  },
  scaffoldFiles: {
    'pyproject.toml': '[project]\nname = "{project}"\nversion = "0.1.0"\n',
  },
});
