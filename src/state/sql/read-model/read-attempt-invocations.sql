SELECT i.id,i.assignment,a.attempt,i.model,i.started,i.ended,i.error,i.metadata,i.usage
FROM invocations i JOIN assignments a ON a.id=i.assignment
WHERE a.attempt IN (SELECT value FROM json_each(:ids)) AND (:invocation IS NULL OR i.id=:invocation)
ORDER BY i.started,i.rowid LIMIT :limit;
