import { readContainedEvidence } from '../../logging/diagnostic-file.js';
import { formatAgentOutputStream } from '@cadre-dev/framework/runtime';
import type { TranscriptTail } from './types.js';

const TRANSCRIPT_TAIL_BYTES = 64 * 1024;

export async function readInvocationTranscript(stateDir: string, locator?: string): Promise<TranscriptTail> {
  if (locator === undefined) return { state: 'absent' };
  try {
    const { buffer, truncated } = await readContainedEvidence(stateDir, locator, TRANSCRIPT_TAIL_BYTES);
    const offset = truncated ? buffer.findIndex(byte => (byte & 0xc0) !== 0x80) : 0;
    const raw = buffer.subarray(Math.max(0, offset)).toString('utf8');
    return { state: 'available', raw, formatted: formatAgentOutputStream(raw), truncated };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { state: 'unavailable' };
    return { state: 'unreadable', detail: String(error) };
  }
}
