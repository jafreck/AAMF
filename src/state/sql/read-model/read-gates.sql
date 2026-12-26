SELECT v.attempt,g.verification,g.name,g.passed,g.skipped,g.duration durationMs
FROM gates g JOIN verifications v ON v.id=g.verification ORDER BY g.verification,g.name;
