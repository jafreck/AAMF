SELECT s.attempt,s.round,s.obligation,s.shard,s.kind,s.status,s.waiver IS NOT NULL hasWaiver,
  r.generation,r.boundary,r.base,r.subject "commit",o.tree subject,json_extract(r.manifest,'$.plan') plan,p.source,
  EXISTS(SELECT 1 FROM current c WHERE c.attempt=s.attempt) applicable
FROM shard_settlements s JOIN convergence_rounds r ON r.id=s.round JOIN objects o ON o.oid=r.subject
LEFT JOIN plans p ON p.id=json_extract(r.manifest,'$.plan')
ORDER BY s.attempt,s.round,s.obligation;
