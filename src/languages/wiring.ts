import { readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AuthoredDelta, CompilationUnitSpec, DeclarativeWiringDelta, FrozenPlan } from '../spec/contracts.js';
import type { Logger } from '../logging/logger.js';
import { ensureDir } from '../util/fs.js';
import type { LanguagePack, ManifestWiringInput } from './types.js';

export interface DeclarativeWiringOptions {
  readonly allowedLocalDepPaths?: readonly string[];
  readonly disallowedWorkspaceDepNames?: readonly string[];
}

/**
 * Compute declarative `manifestDeps` constraints for `unit` from the frozen
 * unit DAG: only transitive upstream prerequisite units may be referenced as
 * local path dependencies, and all non-upstream units (including `unit` itself)
 * are disallowed as workspace/package references.
 */
export function buildUnitWiringDepConstraints(
  plan: FrozenPlan,
  unit: CompilationUnitSpec,
): DeclarativeWiringOptions {
  const unitById = new Map(plan.units.map((u) => [u.id, u]));
  const upstreamIds = new Set<string>();
  const visit = (id: string): void => {
    for (const depId of unitById.get(id)?.dependsOn ?? []) {
      if (depId === unit.id || upstreamIds.has(depId)) continue;
      upstreamIds.add(depId);
      visit(depId);
    }
  };
  visit(unit.id);

  const allowedLocalDepPaths: string[] = [];
  const disallowedWorkspaceDepNames = new Set<string>();
  for (const candidate of plan.units) {
    if (upstreamIds.has(candidate.id)) {
      allowedLocalDepPaths.push(candidate.targetPath);
    } else {
      disallowedWorkspaceDepNames.add(candidate.id);
      if (candidate.packageName) {
        disallowedWorkspaceDepNames.add(candidate.packageName);
      }
    }
  }
  return {
    allowedLocalDepPaths,
    disallowedWorkspaceDepNames: [...disallowedWorkspaceDepNames],
  };
}

async function resolveUnitBarrelRelPath(unitRoot: string, pack: LanguagePack): Promise<string | undefined> {
  if (pack.unitRootBarrels.length === 0) return undefined;
  const candidates = pack.usesSrcSubdir
    ? [
        ...pack.unitRootBarrels.filter((b) => b.startsWith('src/')),
        ...pack.unitRootBarrels.filter((b) => !b.startsWith('src/')),
      ]
    : [...pack.unitRootBarrels];

  for (const rel of candidates) {
    try {
      await readFile(join(unitRoot, rel), 'utf-8');
      return rel;
    } catch {
      // Try next barrel candidate
    }
  }
  return candidates[0];
}

function normalizeGenericLine(line: string): string {
  return line.trim().replace(/\s+/g, ' ');
}

const CARGO_DEP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const CARGO_DEPS_HEADER_RE = /^[ \t]*\[dependencies\][ \t]*(?:#[^\r\n]*)?\r?$/m;
const FORBIDDEN_JS_DEP_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeCargoDepName(name: string): string {
  return name.trim().toLowerCase().replaceAll('_', '-');
}

function validateLocalManifestDepPath(
  rawPath: string,
  worktreeDir: string,
  unitRoot: string,
  allowedLocalDepPaths?: readonly string[],
): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed) return 'empty local dependency path';
  if (hasControlChars(trimmed)) return 'local dependency path contains control characters';
  if (isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('\\')) {
    return `absolute or drive-prefixed path "${trimmed}" is forbidden`;
  }
  const normalizedRel = trimmed.replaceAll('\\', '/');
  const absWorktree = resolve(worktreeDir);
  const absUnitRoot = resolve(unitRoot);
  const absTarget = resolve(absUnitRoot, normalizedRel);
  const relToWorktree = relative(absWorktree, absTarget);
  if (relToWorktree === '..' || relToWorktree.startsWith(`..${sep}`) || isAbsolute(relToWorktree)) {
    return `path "${trimmed}" escapes worktree root`;
  }
  if (absTarget === absUnitRoot) {
    return `path "${trimmed}" references the unit itself`;
  }
  if (allowedLocalDepPaths !== undefined) {
    const allowed = allowedLocalDepPaths.some(
      (p) => resolve(absWorktree, p.replaceAll('\\', '/')) === absTarget,
    );
    if (!allowed) {
      return `path "${trimmed}" is not an allowed upstream prerequisite unit path`;
    }
  }
  return undefined;
}

type TomlInlineValue = string | boolean | readonly string[];

function parseTomlStringToken(
  input: string,
  start: number,
): { readonly value: string; readonly next: number } | undefined {
  const quote = input[start];
  if (quote === "'") {
    const end = input.indexOf("'", start + 1);
    if (end === -1) return undefined;
    return { value: input.slice(start + 1, end), next: end + 1 };
  }
  if (quote !== '"') return undefined;
  let out = '';
  let i = start + 1;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '"') return { value: out, next: i + 1 };
    if (ch === '\\') {
      i += 1;
      if (i >= input.length) return undefined;
      const esc = input[i]!;
      switch (esc) {
        case '"': out += '"'; i += 1; break;
        case '\\': out += '\\'; i += 1; break;
        case 'b': out += '\b'; i += 1; break;
        case 't': out += '\t'; i += 1; break;
        case 'n': out += '\n'; i += 1; break;
        case 'f': out += '\f'; i += 1; break;
        case 'r': out += '\r'; i += 1; break;
        case 'u': {
          const hex = input.slice(i + 1, i + 5);
          if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return undefined;
          const cp = Number.parseInt(hex, 16);
          if (cp >= 0xd800 && cp <= 0xdfff) return undefined;
          out += String.fromCodePoint(cp);
          i += 5;
          break;
        }
        case 'U': {
          const hex = input.slice(i + 1, i + 9);
          if (!/^[0-9A-Fa-f]{8}$/.test(hex)) return undefined;
          const cp = Number.parseInt(hex, 16);
          if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return undefined;
          out += String.fromCodePoint(cp);
          i += 9;
          break;
        }
        default:
          return undefined;
      }
    } else {
      out += ch;
      i += 1;
    }
  }
  return undefined;
}

/**
 * Dependency-free single-line TOML inline-table parser/validator for Cargo
 * `manifestDeps` entries. Allows bare keys (`/^[A-Za-z0-9_-]+$/`) and values
 * limited to valid basic/literal strings, booleans, or flat string arrays,
 * rejecting trailing tokens/comments or malformed syntax.
 */
function parseTomlInlineTable(raw: string): Map<string, TomlInlineValue> | undefined {
  if (!raw.startsWith('{')) return undefined;
  const len = raw.length;
  let i = 1;
  const skipWs = (): void => {
    while (i < len && (raw[i] === ' ' || raw[i] === '\t')) i += 1;
  };
  skipWs();
  if (i >= len || raw[i] === '}') return undefined;

  const fields = new Map<string, TomlInlineValue>();
  let tableClosed = false;
  while (i < len) {
    skipWs();
    const keyStart = i;
    while (i < len && /[A-Za-z0-9_-]/.test(raw[i]!)) i += 1;
    if (i === keyStart) return undefined;
    const key = raw.slice(keyStart, i);
    if (fields.has(key)) return undefined;

    skipWs();
    if (raw[i] !== '=') return undefined;
    i += 1;
    skipWs();
    if (i >= len) return undefined;

    let value: TomlInlineValue;
    const ch = raw[i]!;
    if (ch === '"' || ch === "'") {
      const str = parseTomlStringToken(raw, i);
      if (!str) return undefined;
      value = str.value;
      i = str.next;
    } else if (raw.startsWith('true', i) && !/[A-Za-z0-9_-]/.test(raw[i + 4] ?? '')) {
      value = true;
      i += 4;
    } else if (raw.startsWith('false', i) && !/[A-Za-z0-9_-]/.test(raw[i + 5] ?? '')) {
      value = false;
      i += 5;
    } else if (ch === '[') {
      i += 1;
      skipWs();
      const items: string[] = [];
      let arrayClosed = false;
      if (raw[i] === ']') {
        i += 1;
        arrayClosed = true;
      } else {
        while (i < len) {
          const item = parseTomlStringToken(raw, i);
          if (!item) return undefined;
          items.push(item.value);
          i = item.next;
          skipWs();
          if (raw[i] === ',') {
            i += 1;
            skipWs();
            if (raw[i] === ']') {
              i += 1;
              arrayClosed = true;
              break;
            }
            continue;
          }
          if (raw[i] === ']') {
            i += 1;
            arrayClosed = true;
            break;
          }
          return undefined;
        }
      }
      if (!arrayClosed) return undefined;
      value = items;
    } else {
      return undefined;
    }

    fields.set(key, value);
    skipWs();
    if (raw[i] === ',') {
      i += 1;
      skipWs();
      if (i >= len || raw[i] === '}') return undefined;
      continue;
    }
    if (raw[i] === '}') {
      i += 1;
      tableClosed = true;
      break;
    }
    return undefined;
  }

  if (!tableClosed) return undefined;
  skipWs();
  if (i !== len) return undefined;
  return fields;
}

function extractCargoDependenciesSection(cargo: string): string {
  const lines = cargo.split(/\r?\n/);
  const sectionLines: string[] = [];
  let inDeps = false;
  for (const line of lines) {
    if (/^[ \t]*\[dependencies\][ \t]*(?:#.*)?$/.test(line)) {
      inDeps = true;
      continue;
    }
    if (inDeps) {
      if (/^[ \t]*\[/.test(line)) {
        inDeps = false;
        continue;
      }
      sectionLines.push(line);
    }
  }
  return sectionLines.join('\n');
}

/**
 * Apply declarative `wiringDelta` inside a verification worktree (outside the
 * writer lock). Delegates root barrel merging to `pack.mergeBarrelWiring` when
 * available (falling back to safe line-normalized export deduplication without
 * injecting comment syntax), and applies manifest dependency additions
 * deterministically without giving workers direct write access to protected
 * manifests or root barrels.
 */
export async function applyDeclarativeWiring(
  worktreeDir: string,
  delta: DeclarativeWiringDelta,
  _authoredDelta: AuthoredDelta,
  pack: LanguagePack,
  unitTargetPath?: string,
  logger?: Logger,
  options?: DeclarativeWiringOptions,
): Promise<void> {
  const unitRoot = unitTargetPath ? join(worktreeDir, unitTargetPath) : worktreeDir;

  // 1. Barrel exports / module declarations (prefer active existing barrel on disk)
  const barrelRel = await resolveUnitBarrelRelPath(unitRoot, pack);
  if (barrelRel && ((delta.modules && delta.modules.length > 0) || (delta.exports && delta.exports.length > 0))) {
    const barrelPath = join(unitRoot, barrelRel);
    let existing = '';
    try {
      existing = await readFile(barrelPath, 'utf-8');
    } catch {
      await ensureDir(dirname(barrelPath));
    }

    if (pack.mergeBarrelWiring) {
      const merged = pack.mergeBarrelWiring({
        existingContent: existing,
        barrelRelPath: barrelRel,
        modules: delta.modules ?? [],
        exports: delta.exports ?? [],
      });
      for (const warning of merged.warnings) {
        if (/already (?:bound|declared|exported)/i.test(warning)) {
          logger?.debug(`Barrel wiring (${pack.id}:${barrelRel}): ${warning}`);
        } else {
          logger?.warn(`Barrel wiring (${pack.id}:${barrelRel}): ${warning}`);
        }
      }
      if (merged.changed) {
        await writeFile(barrelPath, merged.content, 'utf-8');
      }
    } else {
      if (delta.modules && delta.modules.length > 0) {
        logger?.debug(
          `Skipping declarative modules [${delta.modules.join(', ')}] for pack "${pack.id}" (no mergeBarrelWiring hook registered)`,
        );
      }
      const existingNormalized = new Set(
        existing
          .split(/\r?\n/)
          .map(normalizeGenericLine)
          .filter((l) => l.length > 0),
      );
      const linesToAppend: string[] = [];
      for (const exp of delta.exports ?? []) {
        const trimmed = exp.trim();
        if (!trimmed) continue;
        const normalized = normalizeGenericLine(trimmed);
        if (existingNormalized.has(normalized)) continue;
        existingNormalized.add(normalized);
        linesToAppend.push(trimmed);
      }
      if (linesToAppend.length > 0) {
        const sep = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
        await writeFile(barrelPath, `${existing}${sep}${linesToAppend.join('\n')}\n`, 'utf-8');
      }
    }
  }

  const dependencies = delta.manifestDeps ?? {};
  const entries = delta.manifestEntries ?? {};
  if (Object.keys(dependencies).length > 0 || Object.keys(entries).length > 0) {
    if (pack.mergeManifestWiring) {
      await pack.mergeManifestWiring({
        languageId: pack.id, worktreeDir, unitRoot, dependencies, entries, logger,
        disallowedWorkspaceDepNames: options?.disallowedWorkspaceDepNames,
        validateLocalPath: (path) => validateLocalManifestDepPath(path, worktreeDir, unitRoot, options?.allowedLocalDepPaths),
      });
    } else {
      logger?.warn(`Manifest wiring (${pack.id}): no manifest wiring hook registered; skipping ${[...Object.keys(dependencies), ...Object.keys(entries)].join(', ')}`);
    }
  }
}

export async function mergeCargoManifestWiring(input: ManifestWiringInput): Promise<void> {
  const { unitRoot, dependencies, entries, logger, validateLocalPath, disallowedWorkspaceDepNames } = input;
  if (Object.keys(dependencies).length > 0 || Object.keys(entries).length > 0) {
      const cargoPath = join(unitRoot, 'Cargo.toml');
      try {
        const original = await readFile(cargoPath, 'utf-8');
        let cargo = original;
        if (Object.keys(dependencies).length > 0 && !CARGO_DEPS_HEADER_RE.test(cargo)) {
          cargo = `${cargo.trimEnd()}\n\n[dependencies]\n`;
        }
        const depsSection = extractCargoDependenciesSection(cargo);
        const disallowedCargoNames = disallowedWorkspaceDepNames
          ? new Set(disallowedWorkspaceDepNames.map(normalizeCargoDepName))
          : undefined;
        const additions: string[] = [];

        for (const [dep, ver] of Object.entries(dependencies)) {
          if (!CARGO_DEP_NAME_RE.test(dep)) {
            logger?.warn(`Manifest wiring (rust): skipping invalid Cargo dependency name "${dep}"`);
            continue;
          }
          if (typeof ver !== 'string' || hasControlChars(ver)) {
            logger?.warn(`Manifest wiring (rust): skipping Cargo dependency "${dep}" with control characters`);
            continue;
          }
          const trimmed = ver.trim();
          if (!trimmed) {
            logger?.warn(`Manifest wiring (rust): skipping Cargo dependency "${dep}" with empty spec`);
            continue;
          }

          const esc = dep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const inDepsSectionRe = new RegExp(`^[ \\t]*["']?${esc}["']?[ \\t]*(?:=|\\.)`, 'm');
          const subtableRe = new RegExp(`^[ \\t]*\\[dependencies\\.["']?${esc}["']?(?:\\]|\\.)`, 'm');
          if (inDepsSectionRe.test(depsSection) || subtableRe.test(cargo)) {
            continue;
          }

          if (trimmed.startsWith('{')) {
            const parsed = parseTomlInlineTable(trimmed);
            if (!parsed) {
              logger?.warn(`Manifest wiring (rust): skipping malformed Cargo inline table for "${dep}": ${trimmed}`);
              continue;
            }
            if (parsed.has('path')) {
              const pathVal = parsed.get('path');
              if (typeof pathVal !== 'string') {
                logger?.warn(`Manifest wiring (rust): skipping Cargo dependency "${dep}" with non-string path`);
                continue;
              }
              const pathErr = validateLocalPath(pathVal);
              if (pathErr) {
                logger?.warn(`Manifest wiring (rust): skipping Cargo dependency "${dep}" (${pathErr})`);
                continue;
              }
            }
            const hasPackageField = parsed.has('package');
            const pkgAlias = hasPackageField ? parsed.get('package') : undefined;
            if (
              hasPackageField
              && (typeof pkgAlias !== 'string' || hasControlChars(pkgAlias) || !CARGO_DEP_NAME_RE.test(pkgAlias))
            ) {
              logger?.warn(`Manifest wiring (rust): skipping Cargo dependency "${dep}" with invalid package alias`);
              continue;
            }
            if (
              disallowedCargoNames
              && (disallowedCargoNames.has(normalizeCargoDepName(dep))
                || (typeof pkgAlias === 'string' && disallowedCargoNames.has(normalizeCargoDepName(pkgAlias))))
            ) {
              logger?.warn(
                `Manifest wiring (rust): skipping Cargo dependency "${dep}" referencing non-upstream workspace unit`,
              );
              continue;
            }
            additions.push(`${dep} = ${trimmed}`);
          } else {
            if (disallowedCargoNames?.has(normalizeCargoDepName(dep))) {
              logger?.warn(
                `Manifest wiring (rust): skipping Cargo dependency "${dep}" referencing non-upstream workspace unit`,
              );
              continue;
            }
            let normalized = trimmed;
            if (
              normalized.length >= 2
              && ((normalized.startsWith('"') && normalized.endsWith('"'))
                || (normalized.startsWith("'") && normalized.endsWith("'")))
            ) {
              normalized = normalized.slice(1, -1);
            }
            if (!normalized || /["'\\#{}[\]=]/.test(normalized)) {
              logger?.warn(`Manifest wiring (rust): skipping unsafe Cargo version spec for "${dep}": ${ver}`);
              continue;
            }
            additions.push(`${dep} = "${normalized}"`);
          }
        }
        if (additions.length > 0) {
          cargo = cargo.replace(CARGO_DEPS_HEADER_RE, (match) => `${match}\n${additions.join('\n')}`);
        }
        const next = mergeCargoFeatures(additions.length > 0 ? cargo : original, entries, logger);
        if (next !== original) await writeFile(cargoPath, next, 'utf-8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
  }
}

export async function mergeJsManifestWiring(input: ManifestWiringInput): Promise<void> {
  const { languageId, unitRoot, dependencies, entries, logger, validateLocalPath, disallowedWorkspaceDepNames } = input;
  if (Object.keys(dependencies).length > 0 || Object.keys(entries).length > 0) {
      const pkgPath = join(unitRoot, 'package.json');
      try {
        const pkg = JSON.parse(await readFile(pkgPath, 'utf-8')) as Record<string, unknown>;
        const rawDeps = pkg['dependencies'];
        const deps: Record<string, string> =
          rawDeps && typeof rawDeps === 'object' && !Array.isArray(rawDeps)
            ? { ...(rawDeps as Record<string, string>) }
            : {};
        const disallowedJsNames = disallowedWorkspaceDepNames
          ? new Set(disallowedWorkspaceDepNames.map((n) => n.trim().toLowerCase()))
          : undefined;
        let changed = false;

        for (const [dep, ver] of Object.entries(dependencies)) {
          if (
            !dep
            || dep !== dep.trim()
            || FORBIDDEN_JS_DEP_KEYS.has(dep)
            || hasControlChars(dep)
          ) {
            logger?.warn(`Manifest wiring (${languageId}): skipping unsafe package dependency name "${dep}"`);
            continue;
          }
          if (typeof ver !== 'string' || !ver.trim() || hasControlChars(ver)) {
            logger?.warn(`Manifest wiring (${languageId}): skipping unsafe version spec for "${dep}"`);
            continue;
          }
          if (Object.prototype.hasOwnProperty.call(deps, dep)) continue;

          const trimmedVer = ver.trim();
          const lowerVer = trimmedVer.toLowerCase();
          if (lowerVer.startsWith('file:') || lowerVer.startsWith('link:')) {
            const rawLocalPath = trimmedVer.slice(trimmedVer.indexOf(':') + 1);
            const pathErr = validateLocalPath(rawLocalPath);
            if (pathErr) {
              logger?.warn(`Manifest wiring (${languageId}): skipping package dependency "${dep}" (${pathErr})`);
              continue;
            }
          } else if (lowerVer.startsWith('workspace:')) {
            const wsSpec = trimmedVer.slice(trimmedVer.indexOf(':') + 1).trim();
            if (wsSpec.startsWith('.') || wsSpec.includes('/') || wsSpec.includes('\\')) {
              const pathErr = validateLocalPath(wsSpec);
              if (pathErr) {
                logger?.warn(`Manifest wiring (${languageId}): skipping workspace path dependency "${dep}" (${pathErr})`);
                continue;
              }
            } else if (disallowedJsNames?.has(dep.toLowerCase())) {
              logger?.warn(
                `Manifest wiring (${languageId}): skipping workspace dependency "${dep}" referencing non-upstream unit`,
              );
              continue;
            }
          }

          deps[dep] = trimmedVer;
          changed = true;
        }
        if (changed) {
          pkg['dependencies'] = deps;
        }
        for (const [key, value] of Object.entries(entries)) {
          if (!['scripts', 'engines'].includes(key) || !value || typeof value !== 'object' || Array.isArray(value)) {
            logger?.warn(`Manifest wiring (${languageId}): unsupported manifest entry "${key}"`);
            continue;
          }
          const current = pkg[key];
          if (current !== undefined && (!current || typeof current !== 'object' || Array.isArray(current))) {
            logger?.warn(`Manifest wiring (${languageId}): skipping non-object manifest entry "${key}"`);
            continue;
          }
          const target = current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
          let entryChanged = false;
          for (const [name, setting] of Object.entries(value)) {
            if (!name || hasControlChars(name) || FORBIDDEN_JS_DEP_KEYS.has(name) || typeof setting !== 'string' || hasControlChars(setting)) {
              logger?.warn(`Manifest wiring (${languageId}): invalid ${key} entry "${name}"`);
              continue;
            }
            if (Object.prototype.hasOwnProperty.call(target, name)) continue;
            Object.defineProperty(target, name, { value: setting, enumerable: true, configurable: true, writable: true });
            entryChanged = true;
          }
          if (entryChanged) {
            pkg[key] = target;
            changed = true;
          }
        }
        if (changed) await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf-8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
  }
}

function mergeCargoFeatures(cargo: string, entries: Readonly<Record<string, unknown>>, logger?: Logger): string {
  if (Object.keys(entries).length === 0) return cargo;
  if (!entries['features'] || typeof entries['features'] !== 'object' || Array.isArray(entries['features'])) {
    logger?.warn('Manifest wiring (rust): only a features object is supported');
    return cargo;
  }
  for (const key of Object.keys(entries)) {
    if (key !== 'features') logger?.warn(`Manifest wiring (rust): unsupported manifest entry "${key}"`);
  }
  const additions: string[] = [];
  for (const [name, values] of Object.entries(entries['features'])) {
    if (!/^[A-Za-z0-9_-]+$/.test(name) || !Array.isArray(values) || !values.every((v) => typeof v === 'string' && /^[A-Za-z0-9_+./?:-]+$/.test(v))) {
      logger?.warn(`Manifest wiring (rust): invalid feature "${name}"`);
      continue;
    }
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const section = cargo.match(/^[ \t]*\[features\][ \t]*(?:#[^\r\n]*)?\r?\n([\s\S]*?)(?=^[ \t]*\[|$(?![\s\S]))/m)?.[1] ?? '';
    if (new RegExp(`^[ \\t]*["']?${escaped}["']?[ \\t]*=`, 'm').test(section)) continue;
    additions.push(`${name} = [${values.map((v) => JSON.stringify(v)).join(', ')}]`);
  }
  if (additions.length === 0) return cargo;
  if (/^[ \t]*\[features\][ \t]*(?:#[^\r\n]*)?$/m.test(cargo)) {
    return cargo.replace(/^[ \t]*\[features\][ \t]*(?:#[^\r\n]*)?$/m, (header) => `${header}\n${additions.join('\n')}`);
  }
  return `${cargo.trimEnd()}\n\n[features]\n${additions.join('\n')}\n`;
}
