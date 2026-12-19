import { z } from 'zod';
import { agentJob, role, type DispatchMetadata } from '../contracts.ts';

const segment = z.object({ sha256: z.string(), bytes: z.int().nonnegative() });
const count = z.int().nonnegative().optional();
export const modelUsage = z.object({ input: count, output: count, cacheRead: count, cacheWrite: count });
export const invocationMetadata = z.object({
  backend: z.string(), job: agentJob.optional(), jobId: z.templateLiteral([role, '.', agentJob]).optional(), effort: z.string().optional(),
  context: z.string().nullable().optional(),
  toolsHash: z.string(), environmentHash: z.string(), retry: z.enum(['initial', 'transport', 'schema']),
  parent: z.string().optional(), sharedPrefix: z.string().optional(), transportHash: z.string().optional(),
  segments: z.object({ role: segment, workspace: segment, unit: segment, task: segment, attempt: segment }).optional(),
  selected: z.array(z.string()).optional(), omitted: z.array(z.string()).optional(), locators: z.array(z.string()).optional(),
});

export function encodeInvocationMetadata(metadata?: DispatchMetadata): string | null {
  return metadata ? JSON.stringify(invocationMetadata.parse(metadata)) : null;
}
