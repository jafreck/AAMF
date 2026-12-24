UPDATE run SET source_json='{"fingerprint":"src","baseline":null,"digest":"digest"}';
INSERT INTO work_items(id,generation,stage,name,stream,policy,scope,profile,deps_json) VALUES
  ('p',1,1,'plan','head','plan','[]','profile','[]'),
  ('t',1,3,'task:a','private:unit','task','[]','profile','[["head",1]]'),
  ('x',2,1,'plan','head','plan','[]','profile','[]');
INSERT INTO attempts(id,work,session,started,ended,outcome,authored_oid,authored_tree,candidate_oid,candidate_tree,wired_oid,wired_tree)
  SELECT 1,'p',owner,1,2,'accepted','main','tree','main','tree','main','tree' FROM run;
INSERT INTO attempts(id,work,session,started,ended,outcome,authored_oid,authored_tree,candidate_oid,candidate_tree,wired_oid,wired_tree)
  SELECT 2,'t',owner,3,4,'accepted','feature','pure','feature','pure','wired','actual' FROM run;
INSERT INTO attempts(id,work,session,started,ended,outcome,authored_oid,authored_tree,candidate_oid,candidate_tree,wired_oid,wired_tree)
  SELECT 3,'x',owner,5,6,'accepted','wired','actual','wired','actual','wired','actual' FROM run;
INSERT INTO decisions(id,attempt,work,disposition,oid,tree,decided,active,request,command,streams_json,active_streams_json) VALUES
  (1,1,'p','administrative','main','tree',2,1,'r1','c1','["head"]','["head"]'),
  (2,2,'t','retain','feature','pure',4,1,'r2','c2','["private:unit"]','["private:unit"]'),
  (3,3,'x','administrative','wired','actual',6,0,'r3','c3','["head"]','[]');
INSERT INTO verifications(id,attempt,kind,subject,actual,started,ended,profile,gates_json)
  VALUES(1,2,'audit','pure','actual',3,4,'profile','[{"name":"audit","passed":true,"diagnostics":"PRIVATE","durationMs":12}]');
INSERT INTO operator_log(id,kind,payload_json,created_at)
  VALUES(1,'export','{"source":null,"acceptance":null,"oid":"main","tree":"tree","ref":"refs/heads/result","expected":null}',1);
