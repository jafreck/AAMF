import { parse as parseToml } from 'smol-toml';
import { SaxesParser } from 'saxes';
import type { LanguageManifestFormat, ManifestDependency, ManifestDependencyEvidence, ManifestReading } from './types.js';

class InvalidManifest extends Error {}

function invalid(reason: string): never {
  throw new InvalidManifest(reason);
}
const record = (value: unknown, label: string): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
    ? value as Record<string, unknown>
    : invalid(`${label} must be a table/object`);
const keys = (value: unknown, label: string): [string, unknown][] =>
  value === undefined ? [] : Object.entries(record(value, label));
const text = (value: unknown, label: string): string =>
  typeof value === 'string' && value.trim() ? value : invalid(`${label} must be a non-empty string`);
function evidence(parse: () => ManifestDependency[]): ManifestDependencyEvidence {
  try {
    return { status: 'available', dependencies: parse() };
  } catch (error) {
    if (!(error instanceof InvalidManifest)) throw error;
    return { status: 'unavailable', reason: error.message };
  }
}
const dependencyReader = (parse: (content: string) => ManifestDependency[]) =>
  (content: string): ManifestReading => ({ dependencies: evidence(() => parse(content)) });

const CARGO_PACKAGE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const PACKAGE_JSON_NAME_RE = /^(@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PYTHON_PACKAGE_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

/** Parse a TOML manifest into its document tree, or `undefined` when the syntax is invalid. */
export function parseTomlManifest(content: string): Record<string, unknown> | undefined {
  try {
    return parseToml(content);
  } catch {
    return undefined;
  }
}

function tableString(doc: Record<string, unknown> | undefined, table: string, key: string, pattern: RegExp): string | undefined {
  const scope = doc?.[table];
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return undefined;
  const value = (scope as Record<string, unknown>)[key];
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

function readCargoManifest(content: string): ManifestReading {
  const doc = parseTomlManifest(content);
  const packageName = tableString(doc, 'package', 'name', CARGO_PACKAGE_NAME_RE);
  return {
    ...(packageName ? { packageName } : {}),
    dependencies: evidence(() => cargoDependencies(doc ?? invalid('invalid Cargo TOML syntax'))),
  };
}

function cargoDependencies(doc: Record<string, unknown>): ManifestDependency[] {
  const dependencies: ManifestDependency[] = [];
  function collect(scope: unknown, section: string, replacement = false): void {
    for (const [key, spec] of keys(scope, section)) {
      const declared = replacement ? key.slice(0, key.lastIndexOf(':')) : key;
      const label = `${section}.${key}`;
      if (!declared) invalid(`invalid dependency name or replacement key in ${label}`);
      if (typeof spec === 'string') {
        dependencies.push({ name: declared, detail: `${label}: ${text(spec, label)}`, source: 'external' });
        continue;
      }
      const fields = record(spec, label);
      const name = fields['package'] === undefined ? declared : text(fields['package'], `${label}.package`);
      const path = fields['path'] === undefined ? undefined : text(fields['path'], `${label}.path`);
      const git = fields['git'] === undefined ? undefined : text(fields['git'], `${label}.git`);
      const version = fields['version'] === undefined ? undefined : text(fields['version'], `${label}.version`);
      const registry = fields['registry'] === undefined ? undefined : text(fields['registry'], `${label}.registry`);
      const workspace = fields['workspace'];
      if (workspace !== undefined && (workspace !== true || path || git || version || registry
        || section === 'workspace.dependencies' || section.startsWith('patch.') || replacement)) {
        invalid(`invalid inherited dependency in ${label}`);
      }
      if (path && git) invalid(`conflicting path and git sources in ${label}`);
      if (workspace !== true && !path && !git && !version) invalid(`missing dependency source in ${label}`);
      dependencies.push({
        name, ...(name !== declared ? { aliases: [declared] } : {}),
        detail: `${label}: ${path ?? git ?? version ?? 'workspace inheritance'}`,
        ...(path ? { source: 'local', localPath: path } : { source: workspace === true ? 'workspace' : 'external' }),
      });
    }
  }

  const tables = ['dependencies', 'dev-dependencies', 'build-dependencies', 'dev_dependencies', 'build_dependencies'];
  for (const table of tables) collect(doc[table], table);
  for (const [target, definition] of keys(doc['target'], 'target')) {
    const targetConfig = record(definition, `target.${target}`);
    for (const table of tables) collect(targetConfig[table], `target.${target}.${table}`);
  }
  if (doc['workspace'] !== undefined) collect(record(doc['workspace'], 'workspace')['dependencies'], 'workspace.dependencies');
  for (const [registry, patches] of keys(doc['patch'], 'patch')) collect(patches, `patch.${registry}`);
  collect(doc['replace'], 'replace', true);
  return dependencies;
}

function readPackageJsonManifest(content: string): ManifestReading {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    parsed = undefined;
  }
  const doc = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  const name = doc?.['name'];
  return {
    ...(typeof name === 'string' && PACKAGE_JSON_NAME_RE.test(name) ? { packageName: name } : {}),
    dependencies: evidence(() => packageJsonDependencies(parsed === undefined ? invalid('invalid package.json syntax') : record(parsed, 'package.json'))),
  };
}

function readPyprojectManifest(content: string): ManifestReading {
  const packageName = tableString(parseTomlManifest(content), 'project', 'name', PYTHON_PACKAGE_NAME_RE);
  return {
    ...(packageName ? { packageName } : {}),
    dependencies: { status: 'unavailable', reason: "no dependency parser for 'pyproject.toml'" },
  };
}

function packageJsonDependencies(doc: Record<string, unknown>): ManifestDependency[] {
  const dependencies: ManifestDependency[] = [];
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const [declared, rawSpec] of keys(doc[section], section)) {
      const spec = text(rawSpec, `${section}.${declared}`);
      if (!declared.trim()) invalid(`empty dependency name in ${section}`);
      const workspace = spec.startsWith('workspace:');
      const alias = /^(?:npm:((?:@[^/@\s]+\/)?[^/@\s:]+)(?:@.+)?|workspace:((?:@[^/@\s]+\/)?[^/@\s:]+)@.+)$/.exec(spec);
      if ((spec.startsWith('npm:') && !alias) || spec === 'workspace:') invalid(`invalid dependency specifier in ${section}.${declared}`);
      const name = alias?.[1] ?? alias?.[2] ?? declared;
      const pathProtocol = /^(?:file|link|portal):/.exec(spec)?.[0];
      const pathSpec = spec.slice(pathProtocol?.length ?? (workspace ? 'workspace:'.length : 0));
      const local = pathProtocol !== undefined || /^(?:\.{1,2}(?:$|[/\\])|[/\\~]|[A-Za-z]:[/\\])/.test(pathSpec);
      let localPath = pathSpec;
      if (local) {
        try {
          localPath = decodeURIComponent(pathSpec);
        } catch {
          invalid(`invalid encoding in ${section}.${declared} path`);
        }
        if (!localPath.trim()) invalid(`empty local dependency path in ${section}.${declared}`);
      }
      const workspaceCandidate = !alias && /^(?:[~^<>=*v\d]|[xX]$)[\w.+~^<>=*| -]*$/.test(spec);
      dependencies.push({
        name, ...(name !== declared ? { aliases: [declared] } : {}),
        detail: `${section}: ${spec}`,
        ...(local ? { source: 'local', localPath } : { source: workspace ? 'workspace' : workspaceCandidate ? 'workspace-candidate' : 'external' }),
      });
    }
  }
  return dependencies;
}

// Go module files have line-oriented directive productions with optional parenthesized blocks.
function goTokens(raw: string, line: number): string[] {
  const tokens: string[] = [];
  const token = /[ \t]*(\/\/.*|=>|[()[\],]|"(?:[^"\\]|\\.)*"|[^\s()[\],"`]+)?/y;
  while (token.lastIndex < raw.length) {
    const match = token.exec(raw);
    if (!match?.[0]) invalid(`invalid Go module token at line ${line}`);
    const value = match[1];
    if (value === undefined || value.startsWith('//')) break;
    if (!value.startsWith('"')) {
      tokens.push(value);
      continue;
    }
    try {
      tokens.push(JSON.parse(value) as string);
    } catch {
      invalid(`unsupported or invalid quoted Go module token at line ${line}`);
    }
  }
  return tokens;
}

function goDependencies(content: string, workspace: boolean): ManifestDependency[] {
  const requirements: { name: string; version: string; line: number }[] = [];
  const replacements = new Map<string, ManifestDependency>();
  const dependencies: ManifestDependency[] = [];
  const moduleDirectives = ['module', 'require', 'exclude', 'retract', 'tool', 'ignore'];
  const blockDirectives = ['require', 'exclude', 'replace', 'retract', 'godebug', 'use', 'tool', 'ignore'];
  const permitted = new Set(['go', 'toolchain', 'godebug', 'replace', ...(workspace ? ['use'] : moduleDirectives)]);
  const version = (value: string | undefined) => !!value && /^v\d[^\s()[\],]*$/.test(value);
  const moduleName = (value: string | undefined) => !!value && /^[\w.+~/-]+$/.test(value) && !value.includes('//');
  let block: string | undefined;
  for (const [index, raw] of content.split(/\r?\n/).entries()) {
    const line = index + 1;
    const tokens = goTokens(raw, line);
    if (tokens.length === 0) continue;
    if (block && tokens.length === 1 && tokens[0] === ')') {
      block = undefined;
      continue;
    }
    const directive = block ?? tokens.shift()!;
    if (!permitted.has(directive)) invalid(`unsupported Go module directive '${directive}' at line ${line}`);
    if (!block && tokens.length === 1 && tokens[0] === '(' && blockDirectives.includes(directive)) {
      block = directive;
      continue;
    }
    const [name, first] = tokens;
    const bad = () => invalid(`invalid Go '${directive}' directive at line ${line}`);
    switch (directive) {
      case 'require':
      case 'exclude':
        if (tokens.length !== 2 || !name || !moduleName(name) || !first || !version(first)) bad();
        if (directive === 'require' && name && first) requirements.push({ name, version: first, line });
        break;
      case 'replace': {
        const arrow = tokens.indexOf('=>');
        const oldVersion = arrow === 2 ? first : undefined;
        const target = tokens[arrow + 1];
        const targetVersion = tokens[arrow + 2];
        const local = target !== undefined && /^(?:\.{1,2}(?:$|[/\\])|[/\\]|[A-Za-z]:[/\\])/.test(target);
        if (!name || !moduleName(name) || (arrow !== 1 && arrow !== 2) || (arrow === 2 && !version(oldVersion))
          || !target || (local ? tokens.length !== arrow + 2 : tokens.length !== arrow + 3 || !moduleName(target) || !version(targetVersion))) {
          invalid(`invalid Go replace directive at line ${line}`);
        }
        const replacement: ManifestDependency = {
          name: local ? name : target, ...(local || target === name ? {} : { aliases: [name] }),
          line, detail: `replace ${name} => ${target}${targetVersion ? ` ${targetVersion}` : ''}`,
          ...(local ? { source: 'local', localPath: target } : { source: 'external' }),
        };
        const key = `${name} ${oldVersion ?? ''}`;
        if (replacements.has(key)) invalid(`duplicate Go replace directive at line ${line}`);
        replacements.set(key, replacement);
        break;
      }
      case 'retract':
        if (!(tokens.length === 1 && version(name)) && !(tokens.length === 5 && name === '['
          && version(first) && tokens[2] === ',' && version(tokens[3]) && tokens[4] === ']')) bad();
        break;
      case 'module':
      case 'tool':
        if (tokens.length !== 1 || !moduleName(name)) bad();
        break;
      case 'go':
        if (tokens.length !== 1 || !name || !/^\d+\.\d+(?:\.\d+)?(?:[a-z]+\d+)?$/.test(name)) bad();
        break;
      case 'godebug':
        if (tokens.length !== 1 || !name || !name.includes('=')) bad();
        break;
      case 'use':
        if (tokens.length !== 1 || !name || /^[()[\],]$/.test(name)) {
          invalid(`invalid Go use directive at line ${line}`);
        }
        dependencies.push({ name, line, detail: `use ${name}`, source: 'local', localPath: name });
        break;
      default:
        if (tokens.length !== 1 || !name || /^[()[\],]$/.test(name)) bad();
    }
  }
  if (block) invalid(`unterminated Go '${block}' block`);
  const used = new Set<ManifestDependency>();
  for (const { name, version: required, line } of requirements) {
    const replacement = replacements.get(`${name} ${required}`) ?? replacements.get(`${name} `);
    if (replacement) used.add(replacement);
    dependencies.push(replacement ?? { name, detail: required, line, source: 'external' });
  }
  for (const replacement of replacements.values()) if (!used.has(replacement)) dependencies.push(replacement);
  return dependencies;
}

interface XmlElement {
  readonly name: string;
  readonly namespace: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: XmlElement[];
  readonly line: number;
  text: string;
}

function xmlProject(content: string, format: string): XmlElement {
  let root: XmlElement | undefined;
  let line = 1;
  const stack: XmlElement[] = [];
  const parser = new SaxesParser({ xmlns: true });
  parser.on('error', () => invalid(`invalid ${format} XML at line ${parser.line}`));
  parser.on('doctype', () => invalid(`${format} DOCTYPE is unsupported`));
  parser.on('opentagstart', () => { line = parser.line; });
  parser.on('opentag', (tag) => {
    const attributes = new Map(Object.values(tag.attributes).filter((attr) => !attr.uri)
      .map((attr) => [attr.local.toLowerCase(), attr.value]));
    const element = { name: tag.local.toLowerCase(), namespace: tag.uri, attributes, children: [], line, text: '' };
    const parent = stack.at(-1);
    if (parent) parent.children.push(element);
    else root = element;
    stack.push(element);
  });
  parser.on('closetag', () => { stack.pop(); });
  const addText = (value: string) => {
    const current = stack.at(-1);
    if (current) current.text += value;
  };
  parser.on('text', addText);
  parser.on('cdata', addText);
  parser.write(content).close();
  return root?.name === 'project' ? root : invalid(`${format} requires a Project root`);
}

const xmlChildren = (element: XmlElement, filter?: string): XmlElement[] =>
  element.children.filter((child) => child.namespace === element.namespace && (filter === undefined || child.name === filter));

function msbuildDependencies(content: string): ManifestDependency[] {
  const root = xmlProject(content, 'MSBuild project');
  const pending = xmlChildren(root).reverse();
  const dependencies: ManifestDependency[] = [];
  while (pending.length > 0) {
    const element = pending.pop()!;
    const tag = element.name;
    if (tag === 'import') invalid(`MSBuild imports at line ${element.line} require project evaluation`);
    if (tag !== 'packagereference' && tag !== 'packagedownload' && tag !== 'globalpackagereference') {
      pending.push(...xmlChildren(element).reverse());
      continue;
    }
    const include = element.attributes.get('include');
    if (include === undefined && (element.attributes.has('update') || element.attributes.has('remove'))) continue;
    const names = text(include, `PackageReference at line ${element.line}`).split(';').map((name) => name.trim());
    if (names.some((name) => !/^[\w.-]+$/.test(name))) invalid(`non-literal or invalid package reference at line ${element.line}`);
    for (const name of names) dependencies.push({ name, line: element.line, detail: 'MSBuild package reference', source: 'external' });
  }
  return dependencies;
}

function mavenDependencies(content: string): ManifestDependency[] {
  const root = xmlProject(content, 'Maven POM');
  const value = (element: XmlElement, name: string) => xmlChildren(element, name)[0]?.text.trim();
  const profiles = xmlChildren(root, 'profiles').flatMap((element) => xmlChildren(element, 'profile'));
  const dependencies: ManifestDependency[] = [];
  function add(dependency: XmlElement, detail: string): void {
    const name = text(value(dependency, 'artifactid'), `artifactId at line ${dependency.line}`);
    const group = text(value(dependency, 'groupid'), `groupId at line ${dependency.line}`);
    if (name.includes('${') || group.includes('${')) invalid(`non-literal Maven dependency coordinates at line ${dependency.line}`);
    dependencies.push({ name: `${group}:${name}`, aliases: [name], detail, line: dependency.line, source: 'external' });
  }
  for (const parent of xmlChildren(root, 'parent')) add(parent, 'Maven parent POM');
  for (const project of [root, ...profiles]) {
    for (const scope of [project, ...xmlChildren(project, 'dependencymanagement')]) {
      for (const dependency of xmlChildren(scope, 'dependencies').flatMap((element) => xmlChildren(element, 'dependency'))) {
        if (scope !== project && value(dependency, 'scope') !== 'import') continue; // Only imported BOMs resolve a package here.
        add(dependency, 'Maven dependency');
      }
    }
  }
  return dependencies;
}

export const cargoManifest: LanguageManifestFormat = {
  name: 'Cargo.toml',
  generatedLockfiles: ['Cargo.lock'],
  read: readCargoManifest,
};

export const packageJsonManifest: LanguageManifestFormat = {
  name: 'package.json',
  generatedLockfiles: ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'],
  read: readPackageJsonManifest,
};

export const goManifest: LanguageManifestFormat = {
  name: 'go.mod',
  generatedLockfiles: ['go.sum'],
  read: dependencyReader((content) => goDependencies(content, false)),
};

export const goWorkspaceManifest: LanguageManifestFormat = {
  name: 'go.work',
  read: dependencyReader((content) => goDependencies(content, true)),
};

export const pythonManifest: LanguageManifestFormat = {
  name: 'pyproject.toml',
  generatedLockfiles: ['poetry.lock', 'uv.lock'],
  read: readPyprojectManifest,
};

export const msbuildManifest: LanguageManifestFormat = {
  name: 'MSBuild project',
  read: dependencyReader(msbuildDependencies),
};

export const mavenManifest: LanguageManifestFormat = {
  name: 'pom.xml',
  read: dependencyReader(mavenDependencies),
};
