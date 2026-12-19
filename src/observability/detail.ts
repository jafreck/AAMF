import { openRunReader } from '../state/read-model.ts';

export function details(file: string, ids: readonly number[]) {
  if (!ids.length) return [];
  return openRunReader(file).snapshot(queries => queries.dashboard.inspector(ids));
}
