import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const oracleDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(oracleDir, '..', '..', '..');
const outDir = join(oracleDir, 'generated');
const rawDir = join(outDir, '.raw');
const require = createRequire(import.meta.url);
const bufBin = require.resolve('@bufbuild/buf/bin/buf');
const binDir = join(repoRoot, 'node_modules', '.bin');
const pathKey = process.platform === 'win32' && 'Path' in process.env ? 'Path' : 'PATH';
const separator = process.platform === 'win32' ? ';' : ':';

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

execFileSync(
  process.execPath,
  [bufBin, 'generate', oracleDir, '--template', join(oracleDir, 'buf.gen.yaml'), '--path', join(oracleDir, 'TransportMessages.proto'), '-o', oracleDir],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      [pathKey]: [binDir, process.env[pathKey] ?? ''].join(separator),
    },
  },
);

const reExportSource = [
  "export { create, fromBinary, toBinary } from '@bufbuild/protobuf';",
  "export * from './TransportMessages_pb.js';",
  '',
].join('\n');

await copyFile(join(rawDir, 'TransportMessages_pb.d.ts'), join(outDir, 'TransportMessages_pb.d.ts'));
await writeFile(join(outDir, 'transport-messages.d.mts'), reExportSource, 'utf8');

try {
  await build({
    stdin: {
      contents: reExportSource,
      resolveDir: rawDir,
      sourcefile: 'transport-messages-entry.js',
    },
    outfile: join(outDir, 'transport-messages.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    minify: true,
    legalComments: 'none',
    logLevel: 'silent',
  });
} finally {
  await rm(rawDir, { recursive: true, force: true });
}
