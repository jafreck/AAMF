import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { generateConfigJsonSchema } from '../src/config.ts';

export function writeConfigSchema(output = resolve(import.meta.dirname, '..', 'config.schema.json')) {
  const next = `${JSON.stringify(generateConfigJsonSchema(), null, 2)}\n`;
  if (!existsSync(output) || readFileSync(output, 'utf8') !== next) {
    writeFileSync(output, next, 'utf8');
  }
}

if (import.meta.main) writeConfigSchema();
