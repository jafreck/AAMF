import { DEFAULT_SCIP_INDEXERS, type ScipIndexerSpec } from '@jafreck/lore';
import type { Spec } from '../config.ts';
import { canonical } from '../contracts.ts';
import { sourceAdapters } from '../languages/index.ts';

export interface Indexer {
  readonly id: string;
  readonly command: string;
  readonly args: string[];
  readonly requiresCompdb: boolean;
  readonly inferTsconfig: boolean;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface IndexerConfiguration {
  readonly effective: Record<string, Indexer>;
  readonly overrides: ScipIndexerSpec[];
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
        inferTsconfig: Boolean(spec.inferTsconfig),
      };
    }
  }
  return map;
}

export function indexerConfiguration(spec: Spec): IndexerConfiguration {
  const effective = defaultIndexers();
  const adapters = sourceAdapters(spec);
  const sourceIds = new Set(adapters.map(adapter => adapter.id));
  for (const adapter of adapters) {
    if (!effective[adapter.id] && adapter.scip?.command) {
      effective[adapter.id] = {
        id: `raa:${adapter.id}`,
        command: adapter.scip.command,
        args: [],
        requiresCompdb: false,
        inferTsconfig: false,
      };
    }
  }
  const grouped = new Map<string, {
    readonly languages: string[];
    readonly command: string;
    readonly args: string[];
    readonly requiresCompdb: boolean;
    readonly inferTsconfig: boolean;
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
  }>();
  let timeoutMs: number | undefined;

  for (const [lang, setting] of Object.entries(spec.source.indexing.indexers)) {
    const prior = effective[lang];
    if (!prior && !sourceIds.has(lang)) throw new Error(`Unknown SCIP indexer language: ${lang}`);
    const command = setting.command ?? prior?.command;
    if (!command) throw new Error(`Missing SCIP indexer command for ${lang}`);
    const args = setting.args ? [...setting.args] : prior ? [...prior.args] : [];
    const requiresCompdb = setting.args
      ? args.some(arg => arg.includes('{compdb}'))
      : Boolean(prior?.requiresCompdb);
    const inferTsconfig = Boolean(prior?.inferTsconfig && command === prior.command);
    const hasEnv = Object.keys(setting.env).length > 0;
    const env = hasEnv ? { ...setting.env } : undefined;
    const cwd = setting.cwd;

    effective[lang] = {
      id: prior?.id ?? `raa:${lang}`,
      command,
      args,
      requiresCompdb,
      inferTsconfig,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(env !== undefined ? { env } : {}),
    };

    if (setting.command !== undefined || setting.args !== undefined || cwd !== undefined || hasEnv) {
      const key = canonical({
        command,
        args,
        requiresCompdb,
        inferTsconfig,
        cwd: cwd ?? null,
        env: env ?? null,
      });
      const existing = grouped.get(key);
      if (existing) {
        existing.languages.push(lang);
      } else {
        grouped.set(key, {
          languages: [lang],
          command,
          args: [...args],
          requiresCompdb,
          inferTsconfig,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(env !== undefined ? { env } : {}),
        });
      }
    }

    if (setting.timeoutMs !== undefined) {
      timeoutMs = timeoutMs === undefined ? setting.timeoutMs : Math.max(timeoutMs, setting.timeoutMs);
    }
  }

  const overrides: ScipIndexerSpec[] = [...grouped.values()].map(entry => {
    const langs = entry.languages.toSorted();
    return {
      id: `raa:${langs.join('+')}`,
      languages: langs,
      command: entry.command,
      args: entry.args,
      ...(entry.requiresCompdb ? { requiresCompdb: true } : {}),
      ...(entry.inferTsconfig ? { inferTsconfig: true } : {}),
      ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
      ...(entry.env !== undefined ? { env: entry.env } : {}),
    };
  });

  return { effective, overrides, ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
}
