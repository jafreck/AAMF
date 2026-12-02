/**
 * @module agents/agent-output-schemas
 *
 * Base Zod schemas and parsing utilities for structured output blocks
 * emitted by AAMF agents.
 * Per-agent schema extensions live in the AGENT_REGISTRY (registry.ts).
 */
import { z } from 'zod';
import { extractCadreJsonWithError } from '@cadre-dev/framework/runtime';

/**
 * Base Zod schema for structured output blocks emitted by AAMF agents.
 * Agents write a fenced ```aamf-json block to stdout with this shape.
 */
export const AamfOutputBase = z.object({
  status: z.enum(['completed', 'failed', 'needs-review']),
  outputFiles: z.array(z.string().min(1)).default([]),
  taskId: z.string().min(1).optional(),
  tokenUsage: z.object({
    prompt: z.number().int(),
    completion: z.number().int(),
    total: z.number().int(),
  }).optional(),
  notes: z.string().optional(),
}).passthrough();

export type AamfOutputBaseType = z.infer<typeof AamfOutputBase>;

export const MISSING_BLOCK_ERROR = 'missing aamf-json block';

/**
 * Extended output schema for the KB indexer pseudo-agent.
 * Not part of the standard AgentName union — used by the KB indexing step.
 */
export const KbIndexerOutput = AamfOutputBase.extend({
  /** Absolute path to the SQLite knowledge-base database written by the indexer. */
  dbPath: z.string().min(1),
});

// ─── Parsing helpers ─────────────────────────────────────────────────────────

/**
 * Extract and validate the last ```aamf-json (or ```cadre-json) fenced block
 * from agent stdout.
 *
 * Tries AAMF's native ```aamf-json marker first, then falls back to the
 * @cadre-dev/framework's ```cadre-json extractor (which includes additional
 * error-recovery heuristics like unescaped-quote repair).
 */
export function parseAamfOutput<T extends z.ZodTypeAny>(
  stdout: string,
  schema: T,
): { data: z.infer<T>; parsed: true } | { parsed: false; error: string } {
  const nativeResult = extractCadreJsonWithError(stdout, 'aamf-json', { select: 'last' });
  let raw: unknown;

  if (nativeResult.parseError === null) {
    raw = nativeResult.parsed;
  } else if (nativeResult.parseError !== 'No aamf-json block found') {
    return { parsed: false, error: `malformed JSON in aamf-json block: ${nativeResult.parseError}` };
  } else {
    const cadreResult = extractCadreJsonWithError(stdout, 'cadre-json', { select: 'last' });
    if (cadreResult.parseError === null) {
      raw = cadreResult.parsed;
    } else if (cadreResult.parseError !== 'No cadre-json block found') {
      return { parsed: false, error: `malformed JSON in cadre-json block: ${cadreResult.parseError}` };
    } else {
      return { parsed: false, error: MISSING_BLOCK_ERROR };
    }
  }

  const result = schema.safeParse(raw);
  if (!result.success) {
    return { parsed: false, error: `schema validation failed: ${result.error.message}` };
  }

  return { data: result.data, parsed: true };
}
