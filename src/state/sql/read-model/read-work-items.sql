SELECT id,name,generation,stage,stream,policy,base,expected,plan,scope,deps_json,deltas_json,protected_json
FROM work_items ORDER BY generation,stage,name,id;
