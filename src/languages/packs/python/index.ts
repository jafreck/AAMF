import { preservesPosixMode } from '../../../platform.ts';
import { definePack, envReference } from '../shared.ts';
import { pythonManifest } from './manifest.ts';
import { extractPythonModules, installedPythonModules } from './modules.ts';
import { pytestReporter } from './reporter.ts';

const pythonBin = preservesPosixMode() ? 'python3' : 'python';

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
    interpreters: ['python', 'py'],
    scriptExtensions: ['.py'],
    extractModules: extractPythonModules,
    fingerprintModules: installedPythonModules,
  },
  environment: {
    cacheEnv: { PIP_CACHE_DIR: 'pip' },
    offlineEnv: { PIP_NO_INDEX: '1' },
  },
  commands: {
    build: `${pythonBin} -m compileall -q .`,
    test: `${pythonBin} -m pytest`,
    testRunner: 'pytest',
    unitBuild: `${pythonBin} -m compileall -q "${envReference('AAMF_UNIT_PATH')}"`,
    unitTest: `${pythonBin} -m pytest "${envReference('AAMF_UNIT_PATH')}" --junitxml="${envReference('AAMF_TEST_REPORT_DIR')}/tests.xml"`,
  },
  scaffoldFiles: {
    'pyproject.toml': '[project]\nname = "{project}"\nversion = "0.1.0"\n',
  },
});
