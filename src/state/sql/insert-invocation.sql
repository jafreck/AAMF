INSERT INTO invocations(
  id, step_id, role, job, model, prefix_hash, prompt_hash, target_tree,
  input_json, output_json, usage_json, diagnostics_json, metadata_json,
  input_tokens, output_tokens, cache_read, cache_write, cost, error,
  started_at, ended_at
) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
