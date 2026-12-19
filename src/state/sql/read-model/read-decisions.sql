SELECT d.id,d.name,d.attempt,d.disposition,a.acceptance IS NOT NULL applicable,
  d.oid,d.tree,d.decided,d.generation,d.plan,d.work FROM decisions d LEFT JOIN applicable a ON a.acceptance=d.id
ORDER BY d.id;
