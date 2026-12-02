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
  // Primary: try aamf-json block (AAMF's native format)
  const blockRegex = /```aamf-json\r?\n([\s\S]*?)```/g;
  let lastMatch: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(stdout)) !== null) {
    lastMatch = match;
  }

  let raw: unknown;

  if (lastMatch) {
    try {
      raw = JSON.parse(lastMatch[1]!.trim());
    } catch (err) {
      return { parsed: false, error: `malformed JSON in aamf-json block: ${String(err)}` };
    }
  } else {
    // Fallback: try cadre-json block via the framework's extractor.
    // This enables forward-compatibility with agents that emit cadre-json
    // blocks and benefits from the framework's unescaped-quote recovery.
    const cadreResult = extractCadreJsonWithError(stdout);
    if (cadreResult.parsed !== null) {
      raw = cadreResult.parsed;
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
