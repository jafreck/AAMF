SELECT session,'convergence' kind,boundary name,reason,CAST(subject AS TEXT) remaining FROM convergence_limits
UNION ALL
SELECT session,'repair' kind,name,reason,remaining FROM repair_limits
ORDER BY session,kind,name;
