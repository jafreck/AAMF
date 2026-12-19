SELECT s.obligation,s.status,s.waiver,s.kind
FROM shard_settlements s
JOIN convergence_rounds r ON r.id=s.round
JOIN candidates c ON c.attempt=s.attempt AND c.oid=r.subject
JOIN shard_uses h ON h.round=s.round AND h.shard=s.shard
JOIN assignments a ON a.id=h.assignment
WHERE s.attempt=? AND r.generation=? AND r.boundary=? AND a.target=? AND a.role='auditor'
  AND a.input->>'job'='verdict' AND a.result->>'status'='pass'
  AND EXISTS(SELECT 1 FROM json_each(a.result,'$.witnessed') WHERE value=s.obligation);
