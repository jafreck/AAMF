SELECT w.stage,w.name,w.stream,w.policy,w.scope,w.profile,
  w.expected IS NOT NULL continued,w.plan,
  coalesce(p.definition,q.definition) definition,
  (SELECT fingerprint FROM sources) source
FROM work w
LEFT JOIN plans p ON p.id=w.plan
LEFT JOIN proposals q ON q.id=w.plan
WHERE w.id=?;
