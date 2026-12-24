SELECT id,attempt,code,severity,category,message,paths FROM findings
WHERE attempt IN (SELECT value FROM json_each(:ids)) ORDER BY id LIMIT :limit;
