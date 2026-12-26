SELECT v.id verification,v.audit
FROM verifications v
JOIN current d ON d.attempt=v.attempt AND d.tree=v.subject
JOIN assignments a ON a.id=v.audit AND a.attempt=v.attempt AND a.role='auditor' AND a.target=v.subject
JOIN gates g ON g.verification=v.id AND g.name='audit' AND g.passed=1 AND g.skipped=0
WHERE v.audit_identity=? AND v.audit_reused IS NULL
  AND a.input->>'job'='audit' AND v.kind='audit' AND v.actual=v.subject
ORDER BY v.id DESC LIMIT 1;
