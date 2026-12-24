SELECT
  json_extract(s.value,'$.obligation') obligation,
  json_extract(s.value,'$.kind') kind,
  json_extract(s.value,'$.status') status,
  json_extract(s.value,'$.shard') shard
FROM convergence_rounds cr,
  json_each(cr.state_json,'$.settlements') s,
  json_each(cr.state_json,'$.reviews') r
JOIN assignments a ON a.id=json_extract(r.value,'$.assignment')
JOIN verifications v ON v.attempt=json_extract(s.value,'$.attempt') AND v.subject=a.target AND v.actual=a.target
WHERE json_extract(r.value,'$.shard')=json_extract(s.value,'$.shard')
  AND json_extract(s.value,'$.attempt')=?
  AND v.subject=?
  AND v.kind='cold'
  AND v.profile=?
  AND EXISTS(SELECT 1 FROM json_each(v.gates_json) g WHERE json_extract(g.value,'$.name')='oracle-verify' AND json_extract(g.value,'$.passed')=1)
  AND EXISTS(SELECT 1 FROM json_each(v.gates_json) g WHERE json_extract(g.value,'$.name')='cold-boundary:api' AND json_extract(g.value,'$.passed')=1)
  AND EXISTS(SELECT 1 FROM json_each(v.gates_json) g WHERE json_extract(g.value,'$.name')='cold-lint:math' AND json_extract(g.value,'$.passed')=1)
ORDER BY obligation,shard
