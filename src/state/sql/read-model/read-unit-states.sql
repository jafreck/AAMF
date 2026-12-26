SELECT generation, unit_id, phase, base_oid, current_oid, merged_oid, needs_reverify, verify_repairs, parity_rounds, updated_at
FROM unit_states
ORDER BY generation, unit_id
