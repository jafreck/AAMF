SELECT w.round,w.ordinal,p.outcome FROM workspace_packages w
JOIN repair_packages p ON p.assignment=w.assignment ORDER BY w.round,w.ordinal;
