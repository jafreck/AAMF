import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

export function sqlModule(files: Record<string, string>) {
  const names = new Set<string>();
  const entries = Object.entries(files).map(([file, text]) => {
    const stem = basename(file, '.sql');
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(stem)) throw new Error(`Invalid SQL name: ${file}`);
    const name = stem.toUpperCase().replaceAll('-', '_');
    if (names.has(name)) throw new Error(`Duplicate SQL name: ${name}`);
    names.add(name);
    return { stem, name, text: text.replaceAll('\r\n', '\n') };
  });
  entries.sort((a, b) => (a.stem < b.stem ? -1 : a.stem > b.stem ? 1 : 0));
  return entries.map(({ name, text }) => `export const ${name} = ${JSON.stringify(text)};\n`).join('');
}

export function bundleSql() {
  const cwd = resolve(import.meta.dirname, '..', 'src/state');
  const files = globSync('sql/**/*.sql', { cwd }).map(file => [file, readFileSync(join(cwd, file), 'utf8')]);
  const output = join(cwd, 'sql.generated.ts');
  const next = sqlModule(Object.fromEntries(files));
  if (!existsSync(output) || readFileSync(output, 'utf8') !== next) {
    writeFileSync(output, next);
  }
}

if (import.meta.main) bundleSql();
