SELECT i.id,a.attempt,t.session,a.role,i.model,i.started,i.ended,i.error IS NOT NULL hasError,
  i.input,i.output,i.cacheRead,i.cacheWrite,i.cost,i.assignment
FROM invocations i JOIN assignments a ON a.id=i.assignment JOIN attempts t ON t.id=a.attempt
ORDER BY i.rowid;
