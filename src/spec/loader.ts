/**
 * AAMF configuration loader.
 *
 * Reads a JSON migration spec, resolves relative paths against the config
 * file's directory, hydrates omitted `target.commands` from the resolved
 * Language Pack, validates with `MigrationSpecSchema`, and deep-freezes the
 * resulting specification.
 *
 * @module spec/loader
 */

import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { resolveLanguageMetadata } from '../languages/metadata.js';
import type { LanguagePackOverrides } from '../languages/types.js';
import {
  MigrationSpecSchema,
  type MigrationSpec,
  type TargetCommands,
} from './schema.js';

const COMMAND_KEYS = ['build', 'test', 'testRunner', 'unitBuild', 'unitTest', 'unitTestRunner', 'unitBoundaryCheck', 'dependencyGraph', 'lint', 'format'] as const;

/**
 * Fill omitted command fields from the resolved Language Pack's `defaultCommands`
 * while preserving any explicitly configured commands.
 */
export function hydrateTargetCommands(
  targetLanguage: string,
  explicit: TargetCommands,
  customPacks?: LanguagePackOverrides,
): TargetCommands {
  const pack = resolveLanguageMetadata(targetLanguage, customPacks);
  const defaults = pack.defaultCommands;
  if (!defaults) {
    return { ...explicit };
  }

  const hydrated: Record<string, string | undefined> = {};
  for (const key of COMMAND_KEYS) {
    const value = explicit[key] ?? defaults[key];
    if (value !== undefined) {
      hydrated[key] = value;
    }
  }
  return hydrated as TargetCommands;
}

/**
 * Validate raw JSON input against `MigrationSpecSchema`, hydrate default target
 * commands from the resolved Language Pack, optionally resolve relative paths
 * against `baseDir`, and return a deeply-frozen `MigrationSpec`.
 */
export function parseMigrationSpec(
  raw: unknown,
  baseDir?: string,
  sourceLabel = 'migration spec',
): MigrationSpec {
  const parsed = MigrationSpecSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  • ${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid configuration in ${sourceLabel}:\n${issues}`);
  }

  const data = parsed.data;
  const hydratedCommands = hydrateTargetCommands(
    data.target.language,
    data.target.commands,
    data.languages,
  );

  const spec: MigrationSpec = {
    ...data,
    source: {
      ...data.source,
      path: baseDir ? resolve(baseDir, data.source.path) : data.source.path,
    },
    target: {
      ...data.target,
      outputPath: baseDir ? resolve(baseDir, data.target.outputPath) : data.target.outputPath,
      commands: hydratedCommands,
    },
    agents: {
      ...data.agents,
      ...(data.agents.replayDir !== undefined
        ? { replayDir: baseDir ? resolve(baseDir, data.agents.replayDir) : data.agents.replayDir }
        : {}),
    },
    pipeline: {
      ...data.pipeline,
      stateDir: baseDir ? resolve(baseDir, data.pipeline.stateDir) : data.pipeline.stateDir,
    },
  };

  return deepFreeze(spec);
}

/**
 * Load, validate, hydrate, and deep-freeze a `migration.config.json` file.
 *
 * Relative paths in `source.path`, `target.outputPath`, `pipeline.stateDir`,
 * and `agents.replayDir` are resolved relative to the config file's directory.
 */
export async function loadMigrationSpec(configPath: string): Promise<MigrationSpec> {
  const absoluteConfigPath = resolve(configPath);
  const baseDir = dirname(absoluteConfigPath);

  let raw: string;
  try {
    raw = await readFile(absoluteConfigPath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new Error(`Configuration file not found: ${absoluteConfigPath}`);
    }
    throw new Error(
      `Failed to read configuration file ${absoluteConfigPath}: ${(err as Error).message}`,
    );
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`Configuration file contains invalid JSON: ${absoluteConfigPath}`);
  }

  return parseMigrationSpec(json, baseDir, absoluteConfigPath);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      deepFreeze(nested);
    }
    Object.freeze(value);
  }
  return value;
}
