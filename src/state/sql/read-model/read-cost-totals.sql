SELECT
  COALESCE(SUM(CASE WHEN role IS NOT NULL THEN 1 ELSE 0 END), 0) AS calls,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(cache_read), 0) AS cache_read,
  COALESCE(SUM(cache_write), 0) AS cache_write,
  CASE WHEN COUNT(cost) > 0 THEN SUM(cost) ELSE NULL END AS cost,
  COALESCE(SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END), 0) AS active_count
FROM attempts
