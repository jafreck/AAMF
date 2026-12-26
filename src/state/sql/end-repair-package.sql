UPDATE repair_packages SET authored=?,
  outcome=CASE WHEN ?=0 AND (SELECT tree FROM objects WHERE oid=base)=? THEN 'no-edit' ELSE 'edited' END
WHERE assignment=? AND outcome IS NULL AND assignment IN (SELECT s.id FROM assignments s JOIN attempts a
  ON a.id=s.attempt JOIN work w ON w.id=a.work WHERE a.session=? AND w.generation=? AND a.outcome IS NULL);
