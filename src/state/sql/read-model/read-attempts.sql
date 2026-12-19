SELECT a.id,w.name,w.stage,w.generation,w.stream,a.session,a.started,a.ended,a.outcome,
  a.authored,c.oid candidate,c.wired,a.work FROM attempts a JOIN work w ON a.work=w.id
LEFT JOIN candidates c ON c.attempt=a.id ORDER BY a.id;
