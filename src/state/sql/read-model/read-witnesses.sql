SELECT w.obligation,w.acceptance,d.disposition,w.verification,v.subject,v.actual,w.plan,
  a.acceptance IS NOT NULL applicable,p.source FROM witnesses w JOIN decisions d ON d.id=w.acceptance
JOIN verifications v ON v.id=w.verification JOIN plans p ON p.id=w.plan
LEFT JOIN applicable a ON a.acceptance=w.acceptance
ORDER BY w.acceptance,w.obligation;
