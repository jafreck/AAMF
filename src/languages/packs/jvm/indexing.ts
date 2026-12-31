import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SaxesParser } from 'saxes';
import { errorCode } from '../../../platform.ts';

function mavenProfiles(text: string) {
  const parser = new SaxesParser({ xmlns: false });
  const stack: string[] = [];
  const profiles = new Map<string, string[]>();
  let current: { id: string; modules: string[] } | undefined;
  let module = '';
  parser.on('opentag', tag => {
    stack.push(tag.name);
    if (tag.name === 'profile') current = { id: '', modules: [] };
    else if (current && tag.name === 'id' && stack.at(-2) === 'profile') current.id = '';
    else if (current && tag.name === 'module' && stack.at(-2) === 'modules') module = '';
  });
  parser.on('text', value => {
    if (!current) return;
    if (stack.at(-1) === 'id' && stack.at(-2) === 'profile') current.id += value;
    else if (stack.at(-1) === 'module' && stack.at(-2) === 'modules') module += value;
  });
  parser.on('closetag', tag => {
    if (current && tag.name === 'module' && stack.at(-2) === 'modules') current.modules.push(module.trim());
    else if (current && tag.name === 'id' && stack.at(-2) === 'profile') current.id = current.id.trim();
    stack.pop();
    if (tag.name === 'profile' && current) {
      if (current.id) profiles.set(current.id, current.modules);
      current = undefined;
    }
  });
  parser.write(text).close();
  return profiles;
}

async function hasRootPom(root: string) {
  try {
    await readFile(join(root, 'pom.xml'));
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

export async function jvmConflictExclusions(root: string): Promise<readonly string[]> {
  if (!await hasRootPom(root)) return [];
  return ['*.sbt', 'project/**', '*.gradle', '*.gradle.kts', 'gradlew', 'gradlew.bat', 'gradle/**', 'build.sc', '.bsp/**', 'mill/**'];
}

export async function prepareJvmMirror(root: string, mirrorRoot: string, files: readonly string[], signal: AbortSignal) {
  let text: string;
  try {
    text = await readFile(join(root, 'pom.xml'), 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
  const selectedPrefixes = new Set<string>();
  for (const file of files) {
    selectedPrefixes.add(file);
    let slash = file.indexOf('/');
    while (slash >= 0) {
      selectedPrefixes.add(file.slice(0, slash));
      slash = file.indexOf('/', slash + 1);
    }
  }
  const profiles = [...mavenProfiles(text)].filter(([, modules]) => modules.some(module => {
    if (!module || module.includes('${') || module.startsWith('/') || module.split('/').includes('..')) return false;
    const target = module.replace(/\/+$/u, '');
    return selectedPrefixes.has(target);
  })).map(([id]) => id);
  if (!profiles.length) return;
  const directory = join(mirrorRoot, '.mvn');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'maven.config');
  let prior = '';
  try {
    prior = await readFile(file, 'utf8');
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  const line = `-P${profiles.join(',')}`;
  if (prior.split(/\r?\n/u).some(entry => entry.trim() === line)) return;
  const content = prior.trimEnd();
  await writeFile(file, `${content ? `${content}\n` : ''}${line}\n`, { signal });
}
