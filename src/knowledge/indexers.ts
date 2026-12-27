import { DEFAULT_SCIP_INDEXERS, type ScipIndexerSpec } from '@jafreck/lore';
import type { Spec } from '../config.ts';
import { sourceAdapters } from '../languages/index.ts';

export interface Indexer {
  readonly id: string;
  readonly command: string;
  readonly args: string[];
  readonly requiresCompdb: boolean;
}

export interface IndexerConfiguration {
  readonly effective: Record<string, Indexer>;
  readonly overrides: ScipIndexerSpec[];
  readonly environment: Record<string, string>;
  readonly timeoutMs?: number;
}

export function defaultIndexers(): Record<string, Indexer> {
  const map: Record<string, Indexer> = {};
  for (const spec of DEFAULT_SCIP_INDEXERS) {
    for (const lang of spec.languages) {
      map[lang] = {
        id: spec.id,
        command: spec.command,
        args: [...spec.args],
        requiresCompdb: Boolean(spec.requiresCompdb),
      };
    }
  }
  return map;
}

export function indexerConfiguration(spec: Spec): IndexerConfiguration {
  const effective = defaultIndexers();
  for (const adapter of sourceAdapters(spec)) {
    if (!effective[adapter.id] && adapter.scip?.command) {
      effective[adapter.id] = {
        id: `aamf:${adapter.id}`,
        command: adapter.scip.command,
        args: [],
        requiresCompdb: false,
      };
    }
  }
  const overrides: ScipIndexerSpec[] = [];
  const environment: Record<string, string> = {};
  let timeoutMs: number | undefined;
  for (const [lang, setting] of Object.entries(spec.source.indexers)) {
    const prior = effective[lang];
    if (!prior) throw new Error(`Unknown SCIP indexer language: ${lang}`);
    if (setting.cwd !== undefined && setting.cwd !== '.') {
      throw new Error(`Unsupported SCIP indexer cwd override for ${lang}: ${setting.cwd}`);
    }
    const command = setting.command ?? prior.command;
    const args = setting.args ? [...setting.args] : [...prior.args];
    const requiresCompdb = setting.args
      ? args.some(arg => arg.includes('{compdb}'))
      : prior.requiresCompdb;
    effective[lang] = { id: prior.id, command, args, requiresCompdb };
    if (setting.command !== undefined || setting.args !== undefined) {
      overrides.push({
        id: `aamf:${lang}`,
        languages: [lang],
        command,
        args: [...args],
        ...(requiresCompdb ? { requiresCompdb: true } : {}),
      });
    }
    if (setting.timeoutMs !== undefined) {
      timeoutMs = timeoutMs === undefined ? setting.timeoutMs : Math.max(timeoutMs, setting.timeoutMs);
    }
    for (const [name, value] of Object.entries(setting.env)) {
      if (environment[name] !== undefined && environment[name] !== value) {
        throw new Error(`Conflicting indexer environment for ${name}`);
      }
      environment[name] = value;
    }
  }
  return { effective, overrides, environment, ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
}
