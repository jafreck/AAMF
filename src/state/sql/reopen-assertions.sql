INSERT OR IGNORE INTO repair_recurrences
SELECT i.assignment,p.finding
FROM repair_inputs i
JOIN package_findings p USING(assignment)
JOIN findings f ON f.id=p.finding
JOIN json_each(?) t ON f.test->>'path'=t.value->>'path' AND f.test->>'name'=t.value->>'name'
WHERE i.attempt=?;
