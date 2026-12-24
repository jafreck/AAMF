SELECT coalesce(t.feedback,CASE WHEN origin.outcome='failed' THEN origin.feedback END) feedback,
  a.result,r.forwarded,a.target,b.oid base,o.oid edited,o.tree
FROM assignments a
JOIN attempts origin ON origin.id=a.attempt
LEFT JOIN response_rejections r ON r.assignment=a.id
LEFT JOIN attempts t ON t.id=r.attempt
LEFT JOIN workspace_packages p ON p.assignment=a.id
LEFT JOIN repair_packages pkg ON pkg.assignment=a.id
LEFT JOIN objects b ON b.oid=pkg.base
LEFT JOIN objects o ON o.oid=coalesce(pkg.authored,origin.authored)
  AND NOT EXISTS(SELECT 1 FROM candidates WHERE attempt=origin.id)
LEFT JOIN convergence_rounds c ON c.id=p.round
LEFT JOIN package_findings f ON f.assignment=a.id
LEFT JOIN repairs link ON link.finding=f.finding
WHERE origin.id<? AND a.role=? AND (origin.work=? OR c.generation=?)
  AND (r.assignment IS NOT NULL OR origin.outcome NOT IN ('error','interrupted'))
  AND (f.assignment IS NULL OR link.alias IN (SELECT value FROM json_each(?)))
ORDER BY a.id DESC,t.id DESC LIMIT 1;
