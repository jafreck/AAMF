SELECT p.assignment,b.oid AS "commit",b.tree,o.oid authored,o.tree edited,f.finding
FROM repair_inputs i
JOIN repair_packages p USING(assignment)
JOIN package_findings f USING(assignment)
JOIN objects b ON p.base=b.oid
JOIN objects o ON p.authored=o.oid
LEFT JOIN repair_recurrences r ON r.assignment=p.assignment AND r.finding=f.finding
WHERE i.attempt=? AND r.finding IS NULL AND p.outcome='edited'
  AND NOT EXISTS(
    SELECT 1 FROM repair_exclusions e
    WHERE e.attempt=i.attempt AND e.assignment=i.assignment
  )
ORDER BY p.assignment;
