SELECT * FROM (
  SELECT i.rowid seq,i.id,i.assignment,a.attempt,i.model,i.started,i.ended,i.error,i.metadata,i.usage,
    ROW_NUMBER() OVER (PARTITION BY a.attempt ORDER BY i.rowid) ordinal
  FROM invocations i
  JOIN assignments a ON a.id=i.assignment
  WHERE a.attempt IN (SELECT value FROM json_each($ids)) AND ($invocation IS NULL OR i.id=$invocation)
)
WHERE ordinal<=$limit OR $invocation IS NOT NULL
ORDER BY attempt,ordinal;
