import type { LanguageManifestFormat, ManifestDependency } from './types.js';

interface CargoDep {
  readonly name: string;
  readonly line: number;
  readonly details: string[];
  packageName?: string;
  local?: boolean;
}

const unquoteKey = (raw: string): string => raw.trim().replace(/^["']|["']$/g, '');
const firstQuotedString = (value: string): string | undefined => {
  const match = /^(?:"([^"]+)"|'([^']+)')/.exec(value);
  return match?.[1] ?? match?.[2];
};

function scanCargoDependencies(content: string): ManifestDependency[] {
  const deps = new Map<string, CargoDep>();
  const ensure = (name: string, line: number, workspace: boolean): CargoDep => {
    const key = `${workspace ? 'ws' : 'dep'}:${name}`;
    const prior = deps.get(key);
    if (prior) return prior;
    const dep: CargoDep = { name, line, details: [] };
    deps.set(key, dep);
    return dep;
  };
  let section: { workspace: boolean; subtable?: string } | undefined;
  for (const [index, raw] of content.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[([^\]]+)\]/.exec(line)?.[1]?.trim();
    if (header !== undefined) {
      const workspace = /^workspace\.dependencies(?:\.(.+))?$/.exec(header);
      const local = /^(?:target\.(?:'[^']*'|"[^"]*"|[^.]+)\.)?(?:dev-|build-)?dependencies(?:\.(.+))?$/.exec(header);
      const sub = (workspace ?? local)?.[1];
      const subtable = sub ? unquoteKey(sub.split('.')[0]!) : undefined;
      section = workspace || local ? { workspace: Boolean(workspace), subtable } : undefined;
      if (section && subtable) ensure(subtable, index + 1, section.workspace);
      continue;
    }

    const eq = line.indexOf('=');
    if (!section || eq <= 0) continue;
    const lhs = line.slice(0, eq).trim();
    const rhs = line.slice(eq + 1).trim();
    const dot = lhs.indexOf('.');
    const name = section.subtable ?? unquoteKey(dot > 0 ? lhs.slice(0, dot) : lhs);
    if (!name) continue;
    const field = section.subtable ? unquoteKey(lhs) : dot > 0 ? unquoteKey(lhs.slice(dot + 1)) : undefined;
    const dep = ensure(name, index + 1, section.workspace);
    if (field !== undefined) {
      if (field === 'path' && firstQuotedString(rhs) !== undefined) dep.local = true;
      if (!section.workspace && field === 'workspace' && /^true\b/.test(rhs)) dep.local = true;
      if (field === 'package') dep.packageName = firstQuotedString(rhs) ?? dep.packageName;
      dep.details.push(`${field} = ${rhs}`);
    } else {
      if (/\bpath\s*=\s*["'][^"']+["']/.test(rhs) || (!section.workspace && /\bworkspace\s*=\s*true\b/.test(rhs))) dep.local = true;
      const pkg = /(?:^|[\s,{])(?:"package"|'package'|package)\s*=\s*/.exec(rhs);
      if (pkg) dep.packageName = firstQuotedString(rhs.slice(pkg.index + pkg[0].length)) ?? dep.packageName;
      dep.details.push(rhs);
    }
  }
  return [...deps.values()].filter((dep) => !dep.local).map((dep) => ({
    name: dep.packageName ?? dep.name, line: dep.line, detail: dep.details.join(', ') || '(empty dependency table)',
  }));
}

const packageJsonDependencySections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

export function declaresJsonDependency(content: string, name: string): boolean | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const lower = name.toLowerCase();
  return packageJsonDependencySections.some((section) => {
    const block: unknown = Reflect.get(parsed, section);
    return !!block && typeof block === 'object' && Object.keys(block).some((key) => key.toLowerCase() === lower);
  });
}

function scanPackageJsonDependencies(content: string): ManifestDependency[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    // The build reports malformed JSON. Do not mask errors in the scanner itself.
    if (!(error instanceof SyntaxError)) throw error;
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const detected: ManifestDependency[] = [];
  for (const section of packageJsonDependencySections) {
    const block: unknown = Reflect.get(parsed, section);
    if (!block || typeof block !== 'object') continue;
    for (const [name, rawSpec] of Object.entries(block)) {
      const spec = typeof rawSpec === 'string' ? rawSpec : JSON.stringify(rawSpec ?? '');
      if (!/^(?:workspace|file|link):/.test(spec)) detected.push({ name, detail: `${section}: "${spec}"` });
    }
  }
  return detected;
}

function scanGoDependencies(content: string): ManifestDependency[] {
  const detected: ManifestDependency[] = [];
  let inRequireBlock = false;
  for (const [index, raw] of content.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    if (/^require\s*\($/.test(line)) {
      inRequireBlock = true;
      continue;
    }
    if (inRequireBlock && line === ')') {
      inRequireBlock = false;
      continue;
    }
    const match = /^require\s+(\S+)\s+(\S+)/.exec(line) ?? (inRequireBlock ? /^(\S+)\s+(\S+)/.exec(line) : null);
    if (match) detected.push({ name: match[1]!, line: index + 1, detail: match[2]! });
  }
  return detected;
}

export const cargoManifest: LanguageManifestFormat = {
  name: 'Cargo.toml',
  generatedLockfiles: ['Cargo.lock'],
  externalDependencies: scanCargoDependencies,
  declaresExternalTarget: (content) => /\b(?:cdylib|staticlib)\b|\[\[\s*bin\s*\]\]/.test(content),
};

export const packageJsonManifest: LanguageManifestFormat = {
  name: 'package.json',
  generatedLockfiles: ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'],
  externalDependencies: scanPackageJsonDependencies,
  declaresExternalTarget: (content) => /"bin"\s*:/.test(content),
  declaresDependency: declaresJsonDependency,
};

export const goManifest: LanguageManifestFormat = {
  name: 'go.mod',
  generatedLockfiles: ['go.sum'],
  externalDependencies: scanGoDependencies,
};

export const pythonManifest: LanguageManifestFormat = {
  name: 'pyproject.toml',
  generatedLockfiles: ['poetry.lock', 'uv.lock'],
};
