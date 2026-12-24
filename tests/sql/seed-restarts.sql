INSERT INTO work_items(id,generation,stage,name,stream,policy,scope,profile)
  VALUES('w',1,2,'skeleton','head','scaffold','[]','profile');
INSERT INTO attempts(id,work,session,started,ended,outcome,authored_oid,authored_tree)
  SELECT 1,'w',owner,1,2,'accepted','o','tree' FROM run;
INSERT INTO attempts(id,work,session,started,ended,outcome,authored_oid,authored_tree)
  SELECT 2,'w',owner,3,4,'accepted','o','tree' FROM run;
INSERT INTO decisions(id,attempt,work,disposition,oid,tree,decided,active,request,command,boundary,parent_boundary,streams_json,active_streams_json) VALUES
  (1,1,'w','publish','o','tree',2,1,'r1','c1','skeleton',NULL,'["head"]','["head"]'),
  (2,2,'w','publish','o','tree',4,1,'r2','c2','cut:u',1,'["head"]','["head"]');
INSERT INTO operator_log(kind,session,generation,key,status,payload_json,created_at)
  SELECT 'invalidation',owner,2,NULL,'installed','{"boundary":1,"boundaryName":"skeleton","selected":null,"kind":"rewind"}',1 FROM run;
INSERT INTO operator_log(kind,session,generation,key,status,payload_json,created_at)
  SELECT 'invalidation',owner,3,'task:a','installed','{"boundary":1,"boundaryName":"skeleton","selected":"task:a","kind":"retry"}',2 FROM run;
INSERT INTO operator_log(kind,session,generation,key,status,payload_json,created_at)
  SELECT 'invalidation',owner,4,'adopt:u','installed','{"boundary":2,"boundaryName":"cut:u","selected":"adopt:u","kind":"adopt"}',3 FROM run;
