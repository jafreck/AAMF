SELECT t.stream,d.id,d.oid,d.tree,d.name,d.attempt,d.generation
FROM tips t JOIN decisions d USING(id) ORDER BY t.stream;
