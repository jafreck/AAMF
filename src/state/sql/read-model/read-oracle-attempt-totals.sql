SELECT COUNT(CASE WHEN role IS NOT NULL THEN 1 END) AS calls,
       COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
       COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
       COALESCE(SUM(COALESCE(cache_read, 0)), 0) AS cache_read,
       COALESCE(SUM(COALESCE(cache_write, 0)), 0) AS cache_write,
       CASE WHEN COUNT(cost) > 0 THEN SUM(cost) ELSE NULL END AS cost
FROM attempts
WHERE scope IN ('oracle', 'oracle-unit')
