INSERT INTO work_items(id,generation,stage,name,stream,policy,scope,profile)
  VALUES('w',1,4,'oracle','head','workspace','[]','profile');
INSERT INTO attempts(id,work,session,started,ended,outcome,feedback)
  SELECT 1,'w',id,1,2,'failed','PRIVATE' FROM sessions WHERE ended IS NOT NULL;
INSERT INTO attempts(id,work,session,started)
  SELECT 2,'w',owner,3 FROM run;
INSERT INTO assignments(id,attempt,role,target,input,result) VALUES
  (1,1,'auditor','tree','{"summary":"PRIVATE"}','{"status":"failed","summary":"PRIVATE"}'),
  (2,2,'resolver','tree','{"summary":"PRIVATE"}',NULL);
INSERT INTO invocations(id,assignment,started,ended,model,prefix,prompt,input,output,cacheRead,cacheWrite,cost,error) VALUES
  ('a',1,1,2,'</script><script>alert(1)</script>','PRIVATE','PRIVATE',100,12,70,NULL,0.2,'PRIVATE'),
  ('b',2,3,NULL,'model','PRIVATE','PRIVATE',NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO findings(id,attempt,work,alias,code,message,paths,obligations,evidence)
  VALUES(1,1,'w','finding-1','bad','PRIVATE','["file"]','[]','PRIVATE');
