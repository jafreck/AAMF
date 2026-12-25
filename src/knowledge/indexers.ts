import { resolveEffectiveScipSettings } from '@jafreck/lore';
import type { Spec } from '../spec.ts';

export interface Indexer {
  command: string;
  args: string[];
  cwd?: string;
}

export interface IndexerConfiguration {
  effective: Record<string, Indexer>;
  overrides: Record<string, Indexer>;
  environment: Record<string, string>;
  timeoutMs?: number;
}

export function indexerConfiguration(spec: Spec): IndexerConfiguration {
  const base = resolveEffectiveScipSettings().indexers;
  const effective: Record<string, Indexer> = {};
  for (const [language, indexer] of Object.entries(base)) {
    effective[language] = { command: indexer.command, args: [...indexer.args],
      ...(indexer.cwd !== undefined ? { cwd: indexer.cwd } : {}) };
  }
  const overrides: Record<string, Indexer> = {};
  const environment: Record<string, string> = {};
  let timeoutMs: number | undefined;
  for (const [language, setting] of Object.entries(spec.source.indexers)) {
    const prior = effective[language];
    if (!prior) throw new Error(`Unknown SCIP indexer language: ${language}`);
    const command = setting.command ?? prior.command;
    const args = setting.args ? [...setting.args] : prior.args;
    const cwd = setting.cwd ?? prior.cwd ?? '.';
    effective[language] = { command, args, ...(cwd !== undefined ? { cwd } : {}) };
    overrides[language] = { command, args: [...args], ...(cwd !== undefined ? { cwd } : {}) };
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
