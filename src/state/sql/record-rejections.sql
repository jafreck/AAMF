INSERT INTO response_rejections
SELECT a.id,a.attempt,?
FROM assignments a
LEFT JOIN repair_packages p ON p.assignment=a.id
WHERE a.attempt=? AND p.outcome IS NOT 'edited' AND a.id=coalesce(?,a.id)
  AND NOT EXISTS(
    SELECT 1 FROM verifications v JOIN gates g ON g.verification=v.id
    WHERE v.attempt=? AND v.kind<>'audit' AND g.passed=0
  )
UNION ALL
SELECT assignment,attempt,0 FROM workspace_admissions WHERE attempt=? AND admitted=0;
