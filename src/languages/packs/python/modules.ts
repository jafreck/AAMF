import { SandboxService } from '@cadre-dev/framework/runtime';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { ModuleRequest } from '../../contract.ts';

const probe = `
import hashlib, importlib.metadata as metadata, importlib.util, pathlib, sys
name = sys.argv[1].split('.')[0]
spec = importlib.util.find_spec(name)
if not spec or not spec.origin or not pathlib.Path(spec.origin).is_file():
    raise SystemExit("Cannot resolve installed module")
files = {pathlib.Path(spec.origin)}
for dist in metadata.distributions():
    if name not in (dist.read_text('top_level.txt') or '').splitlines() and not any(
        f.parts[0] == name or f.parts[0] == name + '.py' for f in dist.files or []
    ):
        continue
    if not dist.files:
        raise SystemExit("Missing installed module inventory")
    for entry in dist.files:
        if entry.suffix in ('.py', '.so', '.pyd', '.dll', '.dylib'):
            files.add(pathlib.Path(dist.locate_file(entry)))
if spec.submodule_search_locations:
    for root in spec.submodule_search_locations:
        files.update(pathlib.Path(root).rglob('*.py'))
h = hashlib.sha256()
for path in sorted(files):
    h.update(str(path).encode() + b'\\0' + hashlib.sha256(path.read_bytes()).digest())
print(h.hexdigest())
`;

export function extractPythonModules(
  argv: readonly string[],
  tool: string,
  findTool: (name: string) => string | null,
): ModuleRequest[] {
  if (!/^python[\d.]*$/.test(tool) || argv[1] !== '-m') return [];
  const name = argv[0];
  const module = argv[2];
  const command = findTool(name);
  if (!module || !/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*$/.test(module) || !command || !isAbsolute(command)) {
    throw new Error('Cannot pin the Python module; use an installed interpreter and literal module name');
  }
  return [{ command, module }];
}

export async function installedPythonModules(requests: readonly ModuleRequest[], signal?: AbortSignal) {
  if (!requests.length) return [];
  const cwd = await mkdtemp(join(tmpdir(), 'aamf-modules-'));
  try {
    const sandbox = new SandboxService({ scratchBaseDir: cwd });
    const health = await sandbox.verifyConfinement();
    if (!health.ok || !health.confined) throw new Error('Confinement required for module resolution');
    const identities: string[] = [];
    for (const { command, module } of requests) {
      signal?.throwIfAborted();
      const prefix = dirname(dirname(command));
      const pyvenvCfg = join(prefix, 'pyvenv.cfg');
      const isVenv = existsSync(pyvenvCfg);
      const readableRoots = [isVenv ? prefix : dirname(command)];
      if (isVenv) {
        const home = /^home\s*=\s*(.+)$/m.exec(readFileSync(pyvenvCfg, 'utf8'))?.[1]?.trim();
        if (home) readableRoots.push(home);
      }
      const result = await sandbox.exec({
        command,
        args: ['-B', '-c', probe, module],
        cwd,
        signal,
        profile: 'offline-verify',
        timeoutMs: 30_000,
        readableRoots,
        writableRoots: [],
      });
      signal?.throwIfAborted();
      const digest = result.stdout.trim();
      if (result.exitCode !== 0 || !/^[a-f0-9]{64}$/.test(digest)) {
        throw new Error(`Cannot fingerprint ${command} -m ${module}; check the installed module and interpreter`);
      }
      identities.push(digest);
    }
    return identities;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
