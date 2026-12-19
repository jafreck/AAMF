SELECT 1 FROM invocations i JOIN assignments s ON s.id=i.assignment
JOIN attempts a ON a.id=s.attempt WHERE (i.ended IS NOT NULL OR a.outcome IS NOT NULL)
  AND (i.input IS NULL OR i.output IS NULL OR json_extract(i.usage,'$.coverage') IN ('partial','unknown'));
