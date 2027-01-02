import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { build, transform } from 'esbuild';

async function notice(name: string, label: string, url: string) {
  const info: unknown = JSON.parse(await readFile(`node_modules/${name}/package.json`, 'utf8'));
  if (!info || typeof info !== 'object'
    || !('version' in info) || typeof info.version !== 'string'
    || !('license' in info) || typeof info.license !== 'string') {
    throw new Error(`Missing version or license for ${name}`);
  }
  return `/*! Includes ${name} ${info.version} (${label}), ${info.license}, source at ${url} */`;
}

const [elk, react, reactDom, flow] = await Promise.all([
  notice('elkjs', 'Eclipse Layout Kernel', 'https://github.com/kieler/elkjs'),
  notice('react', 'React', 'https://github.com/facebook/react'),
  notice('react-dom', 'React DOM', 'https://github.com/facebook/react'),
  notice('@xyflow/react', 'React Flow', 'https://github.com/xyflow/xyflow'),
]);

const { outputFiles } = await build({
  entryPoints: ['src/client/main.tsx'],
  outfile: 'dist/app.js',
  bundle: true,
  minify: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  legalComments: 'none',
  define: { 'process.env.NODE_ENV': '"production"' },
  banner: { js: [elk, react, reactDom, flow].join('\n'), css: flow },
  write: false,
});
const js = outputFiles.find(file => file.path.endsWith('.js'));
const css = outputFiles.find(file => file.path.endsWith('.css'));
if (!js || !css) throw new Error('Expected both JavaScript and CSS from the client build');
const dashboard = await transform(await readFile('src/client/dashboard.css', 'utf8'), {
  loader: 'css',
  minify: true,
  legalComments: 'none',
});
const styles = css.text + dashboard.code;
if (/<\/script|<!--/i.test(js.text)) throw new Error('Unsafe markup in the script bundle');
if (/<\/style/i.test(styles)) throw new Error('Unsafe markup in the stylesheet');
await mkdir('dist', { recursive: true });
await Promise.all([writeFile(js.path, js.contents), writeFile(css.path, styles)]);
