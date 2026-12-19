SELECT i.generation,i.session,
  CASE WHEN r.generation IS NULL THEN 'adopt' WHEN i.selected IS NULL THEN 'rewind' ELSE 'retry' END kind,
  b.name boundary,i.boundary acceptance,i.selected FROM invalidations i JOIN boundaries b ON b.acceptance=i.boundary
LEFT JOIN recovery_intents r USING(generation) ORDER BY i.generation;
