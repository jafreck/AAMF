INSERT INTO objects VALUES('main','tree'),('feature','pure'),('wired','actual');
INSERT INTO work VALUES('w',1,4,'oracle','head',NULL,NULL,NULL,'workspace','[]','profile');
INSERT INTO attempts SELECT 1,'w',owner,1,2,'failed','FEEDBACK',NULL FROM run;
INSERT INTO assignments VALUES(1,1,'resolver','tree','{"task":"BRIEF","context":"HIDDEN"}','{"status":"failed"}');
INSERT INTO invocations(id,assignment,started,ended,model,prefix,prompt,input,output,cost,error,metadata,usage)
  VALUES('a',1,1,2,'model','p','q',1,2,0.1,'BOOM','{"retries":2}','{"turns":3}');
INSERT INTO candidates(attempt,oid,wired) VALUES(1,'feature','wired');
INSERT INTO verifications(id,attempt,kind,subject,actual,started,ended,profile)
  VALUES(1,1,'oracle','pure','actual',1,2,'profile');
INSERT INTO findings(id,attempt,code,message,paths,obligations,severity) VALUES(1,1,'bad','MESSAGE','["a.ts"]','[]','high');
