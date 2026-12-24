SELECT i.id,a.attempt,t.session,a.role,i.model,i.started,i.ended,i.input,i.output,i.cacheRead,i.cacheWrite,i.cost,
  i.error IS NOT NULL hasError,i.assignment,i.usage
FROM invocations i JOIN assignments a ON a.id=i.assignment JOIN attempts t ON t.id=a.attempt
ORDER BY i.started,i.rowid;
