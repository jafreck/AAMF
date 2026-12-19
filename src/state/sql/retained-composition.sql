SELECT 1 FROM (
  SELECT generation,acceptance FROM retained WHERE 'integrate:'||unit=?
  UNION ALL SELECT generation,acceptance FROM retained_tasks WHERE 'task:'||task=?
) r JOIN decisions d ON d.id=r.acceptance WHERE r.generation=? AND r.acceptance=? AND d.base=?;
