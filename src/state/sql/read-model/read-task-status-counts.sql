SELECT status, COUNT(*) AS count
FROM tasks
GROUP BY status
