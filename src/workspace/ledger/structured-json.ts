const RAW_EVIDENCE_KEYS = new Set(['stdout', 'stderr', 'rawStdout', 'rawStderr', 'rawOutput', 'commandOutput', 'transcript']);

export function stringifyStructuredFacts(value: unknown): string {
  const json = JSON.stringify(value, (key, entry: unknown) => RAW_EVIDENCE_KEYS.has(key) ? undefined : entry);
  if (json === undefined) throw new Error('Ledger fact is not JSON serializable');
  return json;
}
