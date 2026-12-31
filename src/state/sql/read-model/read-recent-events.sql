SELECT id, session_id, kind, target, from_commit, to_commit, archive_ref, detail_json, created_at
FROM events
ORDER BY id DESC
LIMIT ?
