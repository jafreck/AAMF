SELECT d.id,w.name,d.attempt,d.disposition,d.active,d.oid,d.tree,d.decided,w.generation,w.plan,d.work,
  d.boundary,d.parent_boundary,d.streams_json,d.active_streams_json,d.lineage_json
FROM decisions d JOIN work_items w ON w.id=d.work ORDER BY d.id;
