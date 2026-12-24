INSERT INTO work_items(id,generation,stage,name,stream,policy,scope,profile)
  VALUES('w',1,4,'oracle','head','workspace','[]','profile');
INSERT INTO attempts(id,work,session,started,ended,outcome,feedback,candidate_oid,candidate_tree,wired_oid,wired_tree)
  SELECT 1,'w',owner,1,2,'failed','FEEDBACK','feature','pure','wired','actual' FROM run;
INSERT INTO assignments(id,attempt,role,target,input,result)
  VALUES(1,1,'resolver','tree','{"task":"BRIEF","context":"HIDDEN"}','{"status":"failed"}');
INSERT INTO invocations(id,assignment,started,ended,model,prefix,prompt,input,output,cost,error,metadata,usage)
  VALUES('a',1,1,2,'model','p','q',1,2,0.1,'BOOM','{"retries":2}','{"turns":3}');
INSERT INTO verifications(id,attempt,kind,subject,actual,started,ended,profile,gates_json)
  VALUES(1,1,'oracle','pure','actual',1,NULL,'profile','[]');
INSERT INTO findings(id,attempt,work,alias,code,message,paths,obligations,severity)
  VALUES(1,1,'w','finding-1','bad','MESSAGE','["a.ts"]','[]','high');
