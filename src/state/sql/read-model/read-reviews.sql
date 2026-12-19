SELECT s.round,s.shard,coalesce(json_array_length(json_extract(a.result,'$.findings')),0) findings,s.blockers
FROM shard_reviews s JOIN assignments a ON a.id=s.assignment;
