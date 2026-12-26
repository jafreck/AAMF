SELECT c.id, c.generation, c.name, c.stage, c.oid, o.tree, c.parent, c.step_id, c.created_at
FROM checkpoints c
JOIN git_objects o ON o.oid = c.oid
ORDER BY c.id
