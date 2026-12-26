SELECT 1
FROM safe_points s
JOIN exports e USING(commit_oid)
JOIN run_meta r ON r.active_commit = s.commit_oid
WHERE r.status = 'completed'
  AND s.name = 'final'
  AND s.current_record = 1
  AND s.active_line = 1
  AND e.confirmed_at IS NOT NULL
  AND e.ref = ?
  AND e.commit_oid = ?
  AND s.tree_oid = ?;
