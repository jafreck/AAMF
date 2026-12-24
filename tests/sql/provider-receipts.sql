SELECT a.id assignment, a.role, w.stage, w.name, i.id dispatch, i.model, i.prefix, i.prompt,
  i.input, i.output, i.cacheRead, i.cacheWrite, i.cost, i.ended-i.started elapsedMs,
  CASE WHEN i.id IS NULL THEN 'not launched' WHEN i.error IS NOT NULL THEN 'failed'
    WHEN i.ended IS NULL THEN 'unknown' ELSE 'returned' END outcome
FROM assignments a JOIN attempts t ON t.id=a.attempt JOIN work_items w ON w.id=t.work
LEFT JOIN invocations i ON i.assignment=a.id ORDER BY a.id,i.started
