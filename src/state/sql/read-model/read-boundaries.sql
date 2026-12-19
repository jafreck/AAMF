SELECT b.name,b.acceptance,a.acceptance IS NOT NULL applicable
FROM boundaries b LEFT JOIN applicable a USING(acceptance) ORDER BY b.acceptance;
