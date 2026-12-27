import { expect, it } from 'vitest';
import { sqlModule } from '../../../scripts/sql.ts';

it('rejects ambiguous or invalid SQL export names before writing a module', () => {
  expect(() => sqlModule({ 'audit/review.sql': 'SELECT 1', 'repair/review.sql': 'SELECT 2' })).toThrow('Duplicate SQL name');
  expect(() => sqlModule({ '2nd review.sql': 'SELECT 1' })).toThrow('Invalid SQL name');
});

it('sorts SQL exports by export stem and normalizes CRLF line endings', () => {
  expect(sqlModule({
    'a/zeta.sql': 'SELECT 2;\r\n',
    'z/alpha.sql': 'SELECT 1;\r\nSELECT 3;\r\n',
  })).toBe(
    'export const ALPHA = "SELECT 1;\\nSELECT 3;\\n";\n'
    + 'export const ZETA = "SELECT 2;\\n";\n',
  );
});
