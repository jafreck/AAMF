UPDATE runs
SET architecture = ?,
    skipped_sources_json = ?,
    skipped_scopes_json = ?,
    skipped_symbols_json = ?,
    dependency_breaks_json = ?,
    status = COALESCE(?, status),
    updated_at = ?
WHERE id = ?
