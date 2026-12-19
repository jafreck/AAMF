SELECT r.alias,c.path
FROM attempts a
JOIN repairs r ON r.work=a.work
LEFT JOIN repair_causes c ON c.attempt=a.id AND c.finding=r.finding
  AND EXISTS(
    SELECT 1 FROM audit_files f
    WHERE f.verification=? AND f.path=c.path AND f.entry IS c.postimage
  )
  AND EXISTS(
    SELECT 1 FROM repair_packages p
    JOIN assignments s ON s.id=p.assignment
    JOIN attempts j ON j.id=s.attempt
    WHERE p.assignment=c.assignment AND p.outcome='edited' AND j.work=a.work AND s.role='resolver'
  )
WHERE a.id=?
ORDER BY r.finding;
