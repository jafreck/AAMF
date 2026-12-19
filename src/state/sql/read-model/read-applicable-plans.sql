SELECT p.id,p.source,p.attempt,c.id acceptance,p.definition
FROM plans p JOIN current c ON c.attempt=p.attempt;
