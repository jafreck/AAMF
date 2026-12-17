export const READ_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_read_history_invocations ON invocations(created_at, id);
CREATE INDEX IF NOT EXISTS idx_read_invocations_stage ON invocations(stage);
CREATE INDEX IF NOT EXISTS idx_read_invocations_generation ON invocations(generation);
CREATE INDEX IF NOT EXISTS idx_read_spans_session ON activity_spans(session_id);
CREATE INDEX IF NOT EXISTS idx_read_gates_unit ON gate_results(unit_id);
CREATE INDEX IF NOT EXISTS idx_read_gates_session ON gate_results(session_id);
CREATE INDEX IF NOT EXISTS idx_read_attempts_session ON attempts(session_id);
`;
