INSERT INTO work VALUES('w',1,4,'oracle','head',NULL,NULL,NULL,'workspace','[]','profile');
INSERT INTO attempts SELECT 1,'w',id,1,2,'failed','PRIVATE',NULL FROM sessions WHERE ended IS NOT NULL;
INSERT INTO attempts SELECT 2,'w',owner,3,NULL,NULL,NULL,NULL FROM run;
INSERT INTO assignments VALUES(1,1,'auditor','tree','PRIVATE','{"status":"failed","summary":"PRIVATE"}'),
  (2,2,'resolver','tree','PRIVATE',NULL);
INSERT INTO invocations(id,assignment,started,ended,model,prefix,prompt,input,output,cacheRead,cacheWrite,cost,error) VALUES
  ('a',1,1,2,'</script><script>alert(1)</script>','PRIVATE','PRIVATE',100,12,70,NULL,0.2,'PRIVATE'),
  ('b',2,3,NULL,'model','PRIVATE','PRIVATE',NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO findings(id,attempt,code,message,paths,obligations,evidence) VALUES(1,1,'bad','PRIVATE','["file"]','[]','PRIVATE');
INSERT INTO repairs VALUES('w',1,'finding-1');
