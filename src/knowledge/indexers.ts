import { resolveEffectiveScipSettings } from '@jafreck/lore';
import type { Spec } from '../config.ts';

export interface Indexer {
  readonly command: string;
  readonly args: string[];
  readonly cwd?: string;
}

export interface IndexerConfiguration {
  readonly effective: Record<string, Indexer>;
  readonly overrides: Record<string, Indexer>;
  readonly environment: Record<string, string>;
  readonly timeoutMs?: number;
}

export function indexerConfiguration(spec: Spec): IndexerConfiguration {
  const base = resolveEffectiveScipSettings().indexers;
  const effective: Record<string, Indexer> = {};
  for (const [lang, indexer] of Object.entries(base)) {
    effective[lang] = {
      command: indexer.command,
      args: [...indexer.args],
      ...(indexer.cwd !== undefined ? { cwd: indexer.cwd } : {}),
    };
  }
  const overrides: Record<string, Indexer> = {};
  const environment: Record<string, string> = {};
  let timeoutMs: number | undefined;
  for (const [lang, setting] of Object.entries(spec.source.indexers)) {
    const prior = effective[lang];
    if (!prior) throw new Error(`Unknown SCIP indexer language: ${lang}`);
    const command = setting.command ?? prior.command;
    const args = setting.args ? [...setting.args] : prior.args;
    const cwd = setting.cwd ?? prior.cwd ?? '.';
    effective[lang] = { command, args, ...(cwd !== undefined ? { cwd } : {}) };
    overrides[lang] = { command, args: [...args], ...(cwd !== undefined ? { cwd } : {}) };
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
