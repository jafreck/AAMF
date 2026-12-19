SELECT p.verification,v.audit
FROM audit_proofs p
JOIN verifications v ON v.id=p.verification
JOIN current d ON d.attempt=v.attempt AND d.tree=v.subject
JOIN assignments a ON a.id=v.audit AND a.attempt=v.attempt AND a.role='auditor' AND a.target=v.subject
JOIN gates g ON g.verification=v.id AND g.name='audit' AND g.passed=1
WHERE p.identity=? AND p.reused IS NULL
  AND a.input->>'job'='audit' AND v.kind='audit' AND v.actual=v.subject
ORDER BY p.verification DESC LIMIT 1;
