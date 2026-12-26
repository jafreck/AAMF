SELECT DISTINCT u.unit
FROM attempt_spillover_units u
JOIN applicable_verifications v ON v.consumer=? AND v.kind='unit:'||u.unit
WHERE u.attempt=? AND v.ended IS NOT NULL AND v.subject=? AND v.actual=? AND v.profile=?
  AND EXISTS(SELECT 1 FROM gates g WHERE g.verification=v.id)
  AND NOT EXISTS(SELECT 1 FROM gates g WHERE g.verification=v.id AND g.passed<>1)
  AND NOT EXISTS(SELECT 1 FROM verifications newer WHERE newer.attempt=v.attempt AND newer.kind=v.kind AND newer.id>v.id);
