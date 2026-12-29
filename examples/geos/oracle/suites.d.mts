export interface OracleRequest {
  id: string;
  op: string;
  a?: string;
  b?: string;
  geoms?: string[];
  formatA?: string;
  formatB?: string;
  precision?: { type: string; scale?: number; offsetX?: number; offsetY?: number };
  prepared?: boolean;
  checkValidOutput?: boolean;
  params?: Record<string, unknown>;
}

export interface ParsedXmlTest {
  req: OracleRequest;
  xmlExpected: string;
}

export interface SuiteMeta {
  id: string;
  category: string;
  threads: number;
  timeoutMs?: number;
  units: string[];
}

export const SUITE_METADATA: SuiteMeta[];
export const UNIT_MAP: Record<string, string[]>;

export function parseXmlTestFile(xmlText: string, suiteId: string, relativeFile: string): ParsedXmlTest[];
export function discoverXmlSuites(sourceDir: string): Promise<Map<string, ParsedXmlTest[]>>;
export function buildCapiSuites(): Map<string, OracleRequest[]>;
