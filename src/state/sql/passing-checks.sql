SELECT v.id,v.kind,v.unit
FROM applicable_verifications v
JOIN gates g ON g.verification=v.id
LEFT JOIN assessments a ON a.verification=v.id
LEFT JOIN verifications newer ON newer.attempt=v.attempt AND newer.kind=v.kind AND newer.id>v.id
WHERE v.consumer=? AND v.profile=? AND v.subject=?
  AND v.actual=CASE WHEN v.kind='audit' THEN v.subject ELSE ? END
  AND v.ended IS NOT NULL AND (v.kind='audit' OR v.audit IS NULL)
  AND newer.id IS NULL AND a.status IS NOT 'blocked'
GROUP BY v.id
HAVING min(g.passed)=1 AND count(*) FILTER (WHERE json_array_length(g.findings)>0)=0;
