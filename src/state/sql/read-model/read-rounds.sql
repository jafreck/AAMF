SELECT id,generation,boundary,pass,json_extract(manifest,'$.kind') kind
FROM convergence_rounds ORDER BY id;
