import { z } from 'zod';

const LogLevelSchema = z.enum(['debug', 'info', 'warn', 'error']);
export type LogLevel = z.infer<typeof LogLevelSchema>;

const correlationFields = {
  runId: z.string(),
  sessionId: z.string(),
  generation: z.number().int().nonnegative(),
  stage: z.number().int().nonnegative(),
  unitId: z.string(),
  taskId: z.string(),
  spanId: z.string(),
  invocationId: z.string(),
};

const CorrelationSchema = z.object(correlationFields).partial();
export type DiagnosticCorrelation = z.infer<typeof CorrelationSchema>;

export const DiagnosticRecordSchema = CorrelationSchema.extend({
  version: z.literal(1),
  timestamp: z.iso.datetime(),
  level: LogLevelSchema,
  source: z.string(),
  message: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type LogEntry = z.infer<typeof DiagnosticRecordSchema>;
