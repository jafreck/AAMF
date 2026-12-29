UPDATE runs
SET skipped_sources_json = ?,
    skipped_scopes_json = ?,
    skipped_symbols_json = ?,
    dependency_breaks_json = ?,
    updated_at = ?
WHERE id = ?
