import { readFile } from 'node:fs/promises';
import { proposal, type Plan } from './contracts.ts';

export interface PlanPreviewOptions { signal?: AbortSignal }
export interface PlanPreview { version: 1; mode: 'Plan'; executed: false; path: string; plan: Plan }

export async function previewPlan(path: string, options: PlanPreviewOptions = {}): Promise<PlanPreview> {
  options.signal?.throwIfAborted();
  const text = await readFile(path, { encoding: 'utf8', signal: options.signal });
  return { version: 1, mode: 'Plan', executed: false, path, plan: proposal.parse(JSON.parse(text)) };
}
