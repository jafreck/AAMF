SELECT DISTINCT g.gate_name
FROM gate_runs g
WHERE g.passed = 1
  AND g.step_id = (
    SELECT g2.step_id
    FROM gate_runs g2
    JOIN steps s ON s.id = g2.step_id
    WHERE s.generation = ?
      AND g2.scope = ?
      AND ((? IS NULL AND g2.unit_id IS NULL) OR g2.unit_id = ?)
    ORDER BY g2.step_id DESC
    LIMIT 1
  )
ORDER BY g.gate_name
