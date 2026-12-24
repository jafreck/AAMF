SELECT id,attempt,role,input,result FROM assignments
WHERE attempt IN (SELECT value FROM json_each(:ids)) ORDER BY id LIMIT :limit;
