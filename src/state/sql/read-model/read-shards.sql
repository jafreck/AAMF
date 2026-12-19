SELECT r.id round,json_extract(s.value,'$.key') key,json_array_length(s.value,'$.files') files,
  json_array_length(s.value,'$.obligations') obligations FROM convergence_rounds r, json_each(r.manifest,'$.shards') s
WHERE r.boundary<>'oracle' ORDER BY r.id,s.key;
