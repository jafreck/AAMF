SELECT s.obligation,s.kind,s.status,s.shard FROM shard_settlements s
JOIN shard_reviews r ON s.round=r.round AND s.shard=r.shard
JOIN assignments a ON a.id=r.assignment
JOIN verifications v ON v.attempt=s.attempt AND v.subject=a.target AND v.actual=a.target
JOIN gates g ON g.verification=v.id AND g.name='oracle-verify' AND g.passed=1
JOIN gates b ON b.verification=v.id AND b.name='cold-boundary:api' AND b.passed=1
JOIN gates l ON l.verification=v.id AND l.name='cold-lint:math' AND l.passed=1
WHERE s.attempt=? AND v.subject=? AND v.kind='cold' AND v.profile=? ORDER BY s.obligation,s.shard
