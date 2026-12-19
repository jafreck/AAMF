SELECT t.feedback,a.result,r.forwarded
FROM assignments a
JOIN attempts origin ON origin.id=a.attempt
LEFT JOIN response_rejections r ON r.assignment=a.id
LEFT JOIN attempts t ON t.id=r.attempt
LEFT JOIN workspace_packages p ON p.assignment=a.id
LEFT JOIN convergence_rounds c ON c.id=p.round
LEFT JOIN package_findings f ON f.assignment=a.id
LEFT JOIN repairs link ON link.finding=f.finding
WHERE origin.id<? AND a.role=? AND (origin.work=? OR c.generation=?)
  AND (f.assignment IS NULL OR link.alias IN (SELECT value FROM json_each(?)))
ORDER BY a.id DESC,t.id DESC LIMIT 1;
