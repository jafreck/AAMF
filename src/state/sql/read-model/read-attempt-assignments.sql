SELECT * FROM (
  SELECT id,attempt,role,json_remove(input,'$.context') input,result,
    ROW_NUMBER() OVER (PARTITION BY attempt ORDER BY id) ordinal
  FROM assignments
  WHERE attempt IN (SELECT value FROM json_each($ids))
)
WHERE ordinal<=$limit
ORDER BY attempt,ordinal;
