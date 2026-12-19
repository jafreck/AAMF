INSERT INTO shard_uses
SELECT ?,r.shard,r.assignment
FROM shard_reviews r
JOIN convergence_rounds c ON c.id=r.round
JOIN assignments a ON a.id=r.assignment
WHERE c.fingerprint=(SELECT fingerprint FROM convergence_rounds WHERE id=?) AND r.shard=?
  AND a.result->>'status'='pass' AND json_array_length(a.result,'$.findings')=0
ORDER BY r.round DESC LIMIT 1;
