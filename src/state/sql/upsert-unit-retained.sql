INSERT INTO unit_state(generation,unit,state,retained_id,retained_tasks_json)
VALUES(?,?,'pending',?,?) ON CONFLICT(generation,unit) DO UPDATE SET
retained_id=excluded.retained_id,retained_tasks_json=excluded.retained_tasks_json;
