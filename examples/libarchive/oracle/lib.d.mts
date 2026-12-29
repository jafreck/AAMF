export class Mismatch extends Error {
  exitCode: number;
  caseId?: string;
  phaseId?: string;
  constructor(message: string, details?: { caseId?: string; phaseId?: string });
}
export class SetupError extends Error {
  exitCode: number;
}
export function sha256(value: Buffer | string): string;
export function decodeUuencode(text: string): Buffer;
export function encodeUuencode(name: string, buffer: Buffer): Buffer;
export function formatMismatchEnvelope(target: string | null, error: Mismatch): Promise<string>;
