SELECT u.round,u.shard,coalesce(json_array_length(json_extract(a.result,'$.findings')),0) findings,r.blockers
FROM shard_uses u
JOIN shard_reviews r USING(assignment)
JOIN assignments a ON a.id=u.assignment;
