SELECT p.id,p.source,p.attempt,c.id acceptance,
  coalesce((SELECT r.plan_json FROM plan_revisions r JOIN run ON run.generation=r.generation
    WHERE r.plan_id=p.id ORDER BY r.revision DESC LIMIT 1), p.definition) definition
FROM plans p JOIN current c ON c.attempt=p.attempt;
