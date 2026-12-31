SELECT d.task_id, d.depends_on
FROM task_deps d
JOIN tasks t ON t.id = d.task_id
WHERE t.unit_id = ?
ORDER BY d.task_id, d.depends_on
