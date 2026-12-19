import { globSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

export function sqlModule(files: Record<string, string>) {
  const names = new Set<string>();
  return Object.keys(files).sort().map(file => {
    const stem = basename(file, '.sql');
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(stem)) throw new Error(`Invalid SQL name: ${file}`);
    const name = stem.toUpperCase().replaceAll('-', '_');
    if (names.has(name)) throw new Error(`Duplicate SQL name: ${name}`);
    names.add(name);
    return `export const ${name} = ${JSON.stringify(files[file])};\n`;
  }).join('');
}

export function bundleSql() {
  for (const target of ['src/state', 'tests']) {
    const cwd = resolve(import.meta.dirname, '..', target);
    const files = globSync('sql/**/*.sql', { cwd }).map(file => [file, readFileSync(join(cwd, file), 'utf8')]);
    writeFileSync(join(cwd, 'sql.generated.ts'), sqlModule(Object.fromEntries(files)));
  }
}

if (import.meta.main) bundleSql();
