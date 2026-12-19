SELECT DISTINCT r.id,json_array_length(r.manifest,'$.shards') expected
FROM shard_settlements s
JOIN convergence_rounds r ON r.id=s.round
JOIN candidates c ON c.attempt=s.attempt AND c.oid=r.subject
JOIN objects o ON o.oid=r.subject
JOIN verifications v ON v.id=? AND v.attempt=c.attempt AND v.subject=o.tree
WHERE s.attempt=? AND r.generation=? AND r.boundary=? AND r.base=? AND r.manifest->>'kind'='verdict'
  AND r.manifest->>'profile'=? AND r.manifest->>'plan'=?;
