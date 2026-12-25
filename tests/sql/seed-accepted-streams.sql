INSERT INTO sources(fingerprint,baseline,digest) VALUES('src',NULL,'digest');
INSERT INTO objects VALUES('main','tree'),('feature','pure'),('wired','actual');
INSERT INTO work VALUES
  ('p',1,1,'plan','head',NULL,NULL,NULL,'plan','[]','profile'),
  ('t',1,3,'task:a','private:unit',NULL,NULL,NULL,'task','[]','profile'),
  ('x',2,1,'plan','head',NULL,NULL,NULL,'plan','[]','profile');
INSERT INTO attempts SELECT 1,'p',owner,1,2,'accepted',NULL,'main' FROM run;
INSERT INTO attempts SELECT 2,'t',owner,3,4,'accepted',NULL,'feature' FROM run;
INSERT INTO attempts SELECT 3,'x',owner,5,6,'accepted',NULL,'wired' FROM run;
INSERT INTO acceptances(id,attempt,disposition,oid,decided,command,request) VALUES
  (1,1,'administrative','main',2,'c1','r1'),(2,2,'retain','feature',4,'c2','r2'),(3,3,'administrative','wired',6,'c3','r3');
INSERT INTO effects VALUES(1,'head'),(2,'private:unit'),(3,'head');
INSERT INTO applicable VALUES(1),(2);
INSERT INTO candidates(attempt,oid,wired) VALUES(2,'feature','wired');
INSERT INTO verifications(id,attempt,kind,subject,actual,started,ended,profile)
  VALUES(1,2,'audit','pure','actual',3,4,'profile');
INSERT INTO gates(verification,name,passed,diagnostics,duration) VALUES(1,'audit',1,'PRIVATE',12);
INSERT INTO exports(id,oid,ref,started) VALUES(1,'main','refs/heads/result',1);
INSERT INTO dependencies VALUES('t','head',1);
