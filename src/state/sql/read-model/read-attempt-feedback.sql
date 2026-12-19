SELECT id,feedback FROM attempts WHERE id IN (SELECT value FROM json_each($ids)) ORDER BY id;
