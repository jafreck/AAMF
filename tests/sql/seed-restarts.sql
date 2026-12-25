INSERT INTO objects VALUES('o','tree');
INSERT INTO work VALUES('w',1,2,'skeleton','head',NULL,NULL,NULL,'scaffold','[]','profile');
INSERT INTO attempts SELECT 1,'w',owner,1,2,'accepted',NULL,'o' FROM run;
INSERT INTO attempts SELECT 2,'w',owner,3,4,'accepted',NULL,'o' FROM run;
INSERT INTO acceptances(id,attempt,disposition,oid,decided,command,request) VALUES
  (1,1,'publish','o',2,'c1','r1'),(2,2,'publish','o',4,'c2','r2');
INSERT INTO boundaries VALUES(1,'skeleton',NULL),(2,'cut:u',1);
INSERT INTO recovery_intents SELECT 2,1,NULL,owner,1,'profile','installed',NULL FROM run;
INSERT INTO recovery_intents SELECT 3,1,'task:a',owner,1,'profile','installed',NULL FROM run;
INSERT INTO invalidations SELECT 2,1,NULL,owner FROM run;
INSERT INTO invalidations SELECT 3,1,'task:a',owner FROM run;
INSERT INTO invalidations SELECT 4,2,'adopt:u',owner FROM run;
