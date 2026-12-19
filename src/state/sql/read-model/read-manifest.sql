SELECT m.attempt,m.ordinal,m.assignment,p.outcome
FROM repair_manifest m LEFT JOIN repair_packages p ON p.assignment=m.assignment ORDER BY m.attempt,m.ordinal;
