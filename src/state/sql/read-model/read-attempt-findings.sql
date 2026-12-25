SELECT * FROM (
  SELECT id,attempt,code,severity,category,message,paths,evidence,test,
    ROW_NUMBER() OVER (PARTITION BY attempt ORDER BY id) ordinal
  FROM findings
  WHERE attempt IN (SELECT value FROM json_each($ids))
)
WHERE ordinal<=$limit
ORDER BY attempt,ordinal;
