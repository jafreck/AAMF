SELECT id,attempt,role,target,json_extract(result,'$.status') status
FROM assignments ORDER BY id;
