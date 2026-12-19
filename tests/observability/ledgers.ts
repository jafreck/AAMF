export const restarts = `
  INSERT INTO objects VALUES('o','tree');
  INSERT INTO work VALUES('w',1,2,'skeleton','head',NULL,NULL,NULL,'scaffold','[]','profile');
  INSERT INTO attempts SELECT 1,'w',owner,1,2,'accepted',NULL,'o' FROM run;
  INSERT INTO attempts SELECT 2,'w',owner,3,4,'accepted',NULL,'o' FROM run;
  INSERT INTO acceptances VALUES(1,1,'publish','o',2),(2,2,'publish','o',4);
  INSERT INTO boundaries VALUES(1,'skeleton',NULL),(2,'cut:u',1);
  INSERT INTO recovery_intents SELECT 2,1,NULL,owner,1,'profile','installed',NULL FROM run;
  INSERT INTO recovery_intents SELECT 3,1,'task:a',owner,1,'profile','installed',NULL FROM run;
  INSERT INTO invalidations SELECT 2,1,NULL,owner FROM run;
  INSERT INTO invalidations SELECT 3,1,'task:a',owner FROM run;
  INSERT INTO invalidations SELECT 4,2,'adopt:u',owner FROM run;
`;

export const privateDetail = `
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
`;
