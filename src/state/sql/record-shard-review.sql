INSERT INTO shard_reviews
SELECT c.id,?,a.id,?
FROM convergence_rounds c
JOIN objects o ON o.oid=c.subject
JOIN assignments a ON a.target=o.tree AND a.role='auditor'
WHERE c.id=? AND a.id=? AND a.attempt=? AND a.input->>'job'=c.manifest->>'kind';
