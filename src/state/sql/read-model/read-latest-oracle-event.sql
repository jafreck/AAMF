SELECT id, session_id, kind, target, from_commit, to_commit, archive_ref, detail_json, created_at
FROM events
WHERE kind = 'oracle'
ORDER BY id DESC
LIMIT 1
