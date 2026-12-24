SELECT a.id,a.attempt,a.target,a.result,a.package_json,
  t.work,t.outcome,t.feedback,t.authored_oid,t.authored_tree,t.candidate_oid,t.repair_json
FROM assignments a JOIN attempts t ON t.id=a.attempt
WHERE t.id<? AND a.role=? ORDER BY a.id DESC;
