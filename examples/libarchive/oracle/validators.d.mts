export function crc32(buffer: Buffer): number;
export function validateTar(
  buffer: Buffer,
  variant?: string,
  options?: { requirePax?: boolean; requireGnu?: boolean },
): { format: string; entries: number; sawPax: boolean; sawGlobalPax: boolean; sawGnu: boolean };
export function validateCpio(buffer: Buffer, variant?: string): { format: string; entries: number };
export function validateZip(
  buffer: Buffer,
  options?: {
    requireZip64?: boolean;
    requireAes?: boolean;
    expectedAesStrength?: number;
    requireDataDescriptor?: boolean;
    expectedMethod?: number;
  },
): { format: string; entries: number; zip64: boolean; sawAes: boolean; sawDataDescriptor: boolean; items: unknown[] };
export function validateXar(buffer: Buffer): { format: string; tocLength: number };
export function validateIso9660(
  buffer: Buffer,
  options?: { requireJoliet?: boolean },
): { format: string; sectors: number; sawJoliet: boolean };
export function validate7zip(buffer: Buffer): { format: string; major: number; minor: number };
export function unwrapFilter(buffer: Buffer, filter: string): { validated: boolean; inner: Buffer | null };
export function validateArchiveBytes(
  buffer: Buffer,
  format: string,
  filters?: string[],
  caseId?: string,
  phaseId?: string,
  options?: Record<string, unknown>,
): Record<string, unknown>;
