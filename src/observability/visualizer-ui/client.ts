import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

let bundle: string | undefined;

export function renderVisualizerClientScript(): string {
  if (bundle !== undefined) return bundle;
  const path = resolve(import.meta.dirname, '../../../dist/observability/visualizer-ui/client.bundle.js');
  try {
    bundle = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error('Visualizer bundle unavailable. Run npm run build before using the visualizer.', { cause: error });
  }
  return bundle;
}
