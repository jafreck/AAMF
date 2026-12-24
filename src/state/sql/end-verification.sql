UPDATE verifications SET ended=?,audit=?,gates_json=?,assessment=?
WHERE id=? AND ended IS NULL AND attempt IN (
  SELECT a.id FROM attempts a JOIN work_items w ON w.id=a.work
  WHERE a.session=? AND a.outcome IS NULL AND w.generation=?
);
