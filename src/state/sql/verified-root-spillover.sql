SELECT 1 ok
FROM attempt_spillovers s
JOIN json_each(s.paths) p
JOIN applicable_verifications v ON v.consumer=? AND v.kind='workspace'
WHERE s.attempt=? AND p.value=? AND v.ended IS NOT NULL AND v.subject=? AND v.actual=? AND v.profile=?
  AND EXISTS(SELECT 1 FROM gates g WHERE g.verification=v.id)
  AND NOT EXISTS(SELECT 1 FROM gates g WHERE g.verification=v.id AND g.passed<>1)
  AND NOT EXISTS(SELECT 1 FROM verifications newer WHERE newer.attempt=v.attempt AND newer.kind=v.kind AND newer.id>v.id);
