SELECT DISTINCT s.role, s.assigned, s.paths
FROM attempt_spillovers s
JOIN attempts a ON a.id=s.attempt
JOIN work w ON w.id=a.work
WHERE w.generation=? AND w.stream=? AND a.outcome='accepted'
ORDER BY s.id;
