SELECT * FROM (
  SELECT v.attempt,g.verification,g.name,g.passed,g.skipped,g.exitCode,g.diagnostics,g.waiver,g.findings,g.binding,
    ROW_NUMBER() OVER (PARTITION BY v.attempt ORDER BY g.verification,g.name) ordinal
  FROM gates g
  JOIN verifications v ON v.id=g.verification
  WHERE v.attempt IN (SELECT value FROM json_each($ids))
)
WHERE ordinal<=$limit
ORDER BY attempt,ordinal;
