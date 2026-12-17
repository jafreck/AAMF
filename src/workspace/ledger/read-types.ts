export interface ReadRevision {
  readonly runId: string;
  readonly revision: number;
}

export interface ReadPage {
  readonly limit: number;
  readonly cursor?: string;
}

export type CursorKey = string | number | null;
export type CursorKeyKind = 'text' | 'rowid' | 'optional-rowid' | 'optional-text';
