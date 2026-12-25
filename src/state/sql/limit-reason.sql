SELECT t.id,EXISTS(SELECT 1 FROM verifications v WHERE v.attempt=t.id AND v.kind='audit') audited,
  count(f.id) FILTER(WHERE coalesce(f.severity,'major') IN ('critical','major')) blockers,
  count(f.id) FILTER(WHERE f.severity='critical') critical
  FROM attempts t JOIN work w ON w.id=t.work LEFT JOIN findings f ON f.attempt=t.id AND NOT EXISTS(
    SELECT 1 FROM repair_seeds s,json_each(s.definition) j WHERE s.attempt=t.id AND json_extract(j.value,'$.id')=f.code)
  WHERE w.name=? AND w.generation=? AND t.outcome IN ('failed','no-edit') AND t.session=?
  GROUP BY t.id ORDER BY t.id;
