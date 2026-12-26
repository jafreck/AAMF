import type { ServerResponse } from 'node:http';
import type { RunInvalidation } from './model.ts';
import type { RunObservations } from './observations.ts';

export type { RunInvalidation };

export function attachEventStream(
  res: ServerResponse,
  observations: RunObservations,
  pollMs = 500,
): () => void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });
  let lastKey = '';
  const push = () => {
    let inv: RunInvalidation;
    try {
      inv = observations.invalidation();
    } catch (error) {
      process.emitWarning(`SSE poll failed: ${String(error)}`, { code: 'AAMF_SSE_POLL' });
      return;
    }
    const key = `${inv.availability}:${inv.runId ?? ''}:${inv.revision}:${inv.liveActive}:${inv.livePhase ?? ''}`;
    if (key === lastKey) return;
    lastKey = key;
    res.write(`event: invalidation\ndata: ${JSON.stringify(inv)}\n\n`);
  };
  push();
  const timer = setInterval(push, pollMs);
  const cleanup = () => {
    clearInterval(timer);
  };
  res.once('close', cleanup);
  return cleanup;
}
