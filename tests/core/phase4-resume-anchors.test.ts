import { describe, it, expect } from 'vitest';
import { parseResumeOption } from '../../src/core/runtime.js';

describe('Phase 4 resume option parsing', () => {
  describe('parseResumeOption', () => {
    it('defaults to fresh run when omitted or false', () => {
      expect(parseResumeOption(undefined)).toEqual({ resume: false, resumeMode: 'integrated' });
      expect(parseResumeOption(false)).toEqual({ resume: false, resumeMode: 'integrated' });
    });

    it('defaults bare --resume to integrated mode', () => {
      expect(parseResumeOption(true)).toEqual({ resume: true, resumeMode: 'integrated' });
      expect(parseResumeOption('integrated')).toEqual({ resume: true, resumeMode: 'integrated' });
    });

    it('parses --resume=epoch explicitly', () => {
      expect(parseResumeOption('epoch')).toEqual({ resume: true, resumeMode: 'epoch' });
      expect(parseResumeOption(true, 'epoch')).toEqual({ resume: true, resumeMode: 'epoch' });
    });

    it('rejects invalid or conflicting resume modes', () => {
      expect(() => parseResumeOption('bogus')).toThrow(/Invalid --resume mode/);
      expect(() => parseResumeOption('integrated', 'epoch')).toThrow(/Conflicting resume modes/);
      expect(() => parseResumeOption(true, 'invalid' as unknown as 'integrated')).toThrow(/Invalid --resume mode/);
    });
  });
});
