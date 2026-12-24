SELECT a.id,w.name,w.stage,w.generation,w.stream,a.session,a.started,a.ended,a.outcome,a.feedback,
  a.authored_oid,a.authored_tree,a.candidate_oid,a.candidate_tree,a.wired_oid,a.wired_tree,a.work,a.repair_json
FROM attempts a JOIN work_items w ON w.id=a.work ORDER BY a.id;
