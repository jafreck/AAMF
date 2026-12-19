SELECT w.obligation,w.acceptance,d.disposition,w.verification,v.subject,v.actual,w.plan,
  a.acceptance IS NOT NULL applicable FROM witnesses w JOIN decisions d ON d.id=w.acceptance
JOIN verifications v ON v.id=w.verification LEFT JOIN applicable a ON a.acceptance=w.acceptance
ORDER BY w.acceptance,w.obligation;
