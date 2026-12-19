SELECT p.finding,w.name,w.generation,p.acceptance,a.acceptance IS NOT NULL applicable,p.work
FROM packages p JOIN work w ON w.id=p.work LEFT JOIN applicable a USING(acceptance)
ORDER BY p.finding,w.rowid,p.acceptance;
