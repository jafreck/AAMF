import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, transform } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = resolve(root, 'src/observability/client.generated.ts');

interface PackageInfo {
  version: string;
  license: string;
}

function readPackage(name: string): PackageInfo {
  return JSON.parse(readFileSync(resolve(root, 'node_modules', name, 'package.json'), 'utf8')) as PackageInfo;
}

const bannerPackages = [
  ['elkjs', 'Eclipse Layout Kernel', 'https://github.com/kieler/elkjs'],
  ['react', 'React', 'https://github.com/facebook/react'],
  ['react-dom', 'React DOM', 'https://github.com/facebook/react'],
  ['@xyflow/react', 'React Flow', 'https://github.com/xyflow/xyflow'],
] as const;

export async function bundle() {
  const banner = bannerPackages.map(([name, label, url]) => {
    const info = readPackage(name);
    return `/*! Includes ${name} ${info.version} (${label}), ${info.license}, source at ${url} */`;
  }).join('\n');
  const { outputFiles } = await build({
    entryPoints: [resolve(root, 'src/observability/client/main.tsx')],
    outfile: resolve(root, 'dist-client/client.js'),
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    legalComments: 'none',
    define: { 'process.env.NODE_ENV': '"production"' },
    banner: { js: banner },
    write: false,
    logLevel: 'warning',
  });
  const jsFile = outputFiles.find(file => file.path.endsWith('.js'));
  if (!jsFile) throw new Error('The client bundle did not emit JavaScript');
  const cssFile = outputFiles.find(file => file.path.endsWith('.css'));
  const dashboardCssSource = readFileSync(resolve(root, 'src/observability/client/dashboard.css'), 'utf8');
  const { code: dashboardCss } = await transform(dashboardCssSource, {
    loader: 'css',
    minify: true,
    legalComments: 'none',
    logLevel: 'warning',
  });
  const code = jsFile.text;
  const css = `${cssFile?.text ?? ''}${dashboardCss}`;
  if (/<\/script|<!--/i.test(code)) throw new Error('The client bundle contains markup that would end its script element');
  if (/<\/style/i.test(css)) throw new Error('The client stylesheet contains markup that would end its style element');
  const next = `export const css: string = ${JSON.stringify(css)};\nconst client: string = ${JSON.stringify(code)};\nexport default client;\n`;
  mkdirSync(dirname(output), { recursive: true });
  if (!existsSync(output) || readFileSync(output, 'utf8') !== next) {
    writeFileSync(output, next);
  }
}

if (import.meta.main) await bundle();
