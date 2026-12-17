import type { CursorKey, CursorKeyKind, ReadPage, ReadRevision } from './read-types.js';

export class InvalidReadCursorError extends Error {
  constructor() {
    super('Invalid page cursor for this view');
  }
}

export class StaleReadCursorError extends Error {
  constructor(readonly current?: ReadRevision) {
    super('Page cursor no longer matches the committed run revision');
  }
}

export interface CursorScope {
  readonly view: string;
  readonly scope: readonly (string | boolean)[];
  readonly order: string;
  readonly keys: readonly CursorKeyKind[];
  readonly validateKeys?: (keys: readonly CursorKey[]) => boolean;
}

function isKey(value: unknown, kind: CursorKeyKind): value is CursorKey {
  if (kind.startsWith('optional-') && value === null) return true;
  if (kind.endsWith('text')) return typeof value === 'string';
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function readCursor(page: ReadPage | undefined, marker: ReadRevision | undefined, layout: CursorScope): CursorKey[] | undefined {
  if (page && (!Number.isSafeInteger(page.limit) || page.limit < 1 || page.limit > 200)) {
    throw new InvalidReadCursorError();
  }
  const token = page?.cursor;
  if (token === undefined) return undefined;
  if (token.length > 16_384) throw new InvalidReadCursorError();
  try {
    const bytes = Buffer.from(token, 'base64url');
    if (bytes.toString('base64url') !== token) throw new InvalidReadCursorError();
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    if (!Array.isArray(parsed)) throw new InvalidReadCursorError();
    const [version, view, scope, order, runId, revision, keys] = parsed as unknown[];
    if (parsed.length !== 7 || version !== 1 || view !== layout.view || order !== layout.order
      || JSON.stringify(scope) !== JSON.stringify(layout.scope) || typeof runId !== 'string' || runId.length === 0
      || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || !Array.isArray(keys)
      || keys.length !== layout.keys.length || !layout.keys.every((kind, i) => isKey(keys[i], kind))
      || (layout.validateKeys && !layout.validateKeys(keys))) {
      throw new InvalidReadCursorError();
    }
    if (runId !== marker?.runId || revision !== marker.revision) throw new StaleReadCursorError(marker);
    return keys;
  } catch (error) {
    if (error instanceof StaleReadCursorError) throw error;
    throw new InvalidReadCursorError();
  }
}

export function writeCursor(marker: ReadRevision, layout: CursorScope, keys: readonly CursorKey[]): string {
  return Buffer.from(JSON.stringify([1, layout.view, layout.scope, layout.order, marker.runId, marker.revision, keys])).toString('base64url');
}
