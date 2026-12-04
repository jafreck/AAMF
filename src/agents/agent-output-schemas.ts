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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Isolate the last complete, non-nested fenced block for `marker`.
 *
 * When a streamed CLI retries mid-response, an aborted stream may leave an
 * unclosed opening fence (e.g. `` ```aamf-json\n{... ``) immediately before a
 * subsequent complete fenced block. Pairing each opening fence only with a
 * closing fence that appears BEFORE the next opening fence guarantees an
 * aborted stream cannot swallow or corrupt a later valid block.
 */
function isolateLastCompleteFencedBlock(content: string, marker: string): string | null {
  const escaped = escapeRegExp(marker);
  const openRe = new RegExp('```' + escaped + '[ \\t]*\\r?\\n', 'g');
  const closeRe = /\r?\n```[ \t]*(?=\r?\n|$)/g;

  const opens: Array<{ start: number; bodyStart: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(content)) !== null) {
    opens.push({ start: match.index, bodyStart: match.index + match[0].length });
  }
  if (opens.length === 0) return null;

  const closes: Array<{ start: number; end: number }> = [];
  while ((match = closeRe.exec(content)) !== null) {
    closes.push({ start: match.index, end: match.index + match[0].length });
  }
  if (closes.length === 0) return null;

  let lastBlock: string | null = null;
  for (let i = 0; i < opens.length; i++) {
    const open = opens[i]!;
    const nextOpenStart = i + 1 < opens.length ? opens[i + 1]!.start : Infinity;
    const closing = closes.find(c => c.start >= open.bodyStart && c.start < nextOpenStart);
    if (closing) {
      lastBlock = content.slice(open.start, closing.end);
    }
  }
  return lastBlock;
}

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
  const isolatedNative = isolateLastCompleteFencedBlock(stdout, 'aamf-json');
  const nativeResult = extractCadreJsonWithError(isolatedNative ?? stdout, 'aamf-json', { select: 'last' });
  let raw: unknown;

  if (nativeResult.parseError === null) {
    raw = nativeResult.parsed;
  } else if (nativeResult.parseError !== 'No aamf-json block found') {
    return { parsed: false, error: `malformed JSON in aamf-json block: ${nativeResult.parseError}` };
  } else {
    const isolatedCadre = isolateLastCompleteFencedBlock(stdout, 'cadre-json');
    const cadreResult = extractCadreJsonWithError(isolatedCadre ?? stdout, 'cadre-json', { select: 'last' });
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
