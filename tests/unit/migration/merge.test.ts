import { describe, expect, it } from 'vitest';
import { hasConflictMarkers } from '../../../src/migration/dispatch.ts';

describe('hasConflictMarkers', () => {
  it('allows standalone markdown setext headings when no conflict boundaries exist', () => {
    expect(hasConflictMarkers('Title\n=======\n\nBody text\n')).toBe(false);
    expect(hasConflictMarkers('=======\n')).toBe(false);
    expect(hasConflictMarkers('<<<<<<<not-a-marker\n')).toBe(false);
  });

  it('rejects dangling opening or closing conflict markers', () => {
    expect(hasConflictMarkers('<<<<<<< ours\nonly opening\n')).toBe(true);
    expect(hasConflictMarkers('=======\n>>>>>>> theirs\n')).toBe(true);
    expect(hasConflictMarkers('>>>>>>> theirs\n=======\n<<<<<<< ours\n')).toBe(true);
    expect(hasConflictMarkers('<<<<<<<\n')).toBe(true);
    expect(hasConflictMarkers('>>>>>>>\n')).toBe(true);
  });

  it('detects complete 3-way and diff3 conflict blocks', () => {
    expect(hasConflictMarkers('<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n')).toBe(true);
    expect(hasConflictMarkers('<<<<<<< HEAD\na\n||||||| base\nc\n=======\nb\n>>>>>>> branch\n')).toBe(true);
    expect(hasConflictMarkers('<<<<<<<\na\n=======\nb\n>>>>>>>\n')).toBe(true);
  });
});
