export const run = 'SELECT id,generation,revision,owner FROM run';

export const unchanged = 'SELECT 1 FROM run WHERE id=? AND revision=?';

export const applicablePlans = `SELECT p.id,p.source,p.attempt,c.id acceptance,p.definition
  FROM plans p JOIN current c ON c.attempt=p.attempt`;

export const tips = `SELECT t.stream,d.id,d.oid,d.tree,d.name,d.attempt,d.generation
  FROM tips t JOIN decisions d USING(id) ORDER BY t.stream`;

export const plans = 'SELECT id,source,attempt FROM plans ORDER BY attempt';

export const sources = 'SELECT fingerprint,baseline IS NOT NULL hasBaseline,digest FROM sources ORDER BY fingerprint';

export const sessions = 'SELECT id,started,ended,outcome,interruptedAt,error IS NOT NULL hasError FROM sessions ORDER BY rowid';

export const work = 'SELECT id,name,generation,stage,stream,policy,base,expected,plan,scope FROM work ORDER BY rowid';

export const dependencies = `SELECT w.name,d.work,d.stream,d.version,v.name dependency
  FROM dependencies d JOIN work w ON w.id=d.work JOIN decisions v ON v.id=d.version
  ORDER BY w.rowid,d.stream`;

export const compositions = 'SELECT * FROM composition_inputs ORDER BY work,ordinal';

export const attempts = `SELECT a.id,w.name,w.stage,w.generation,w.stream,a.session,a.started,a.ended,a.outcome,
  a.authored,c.oid candidate,c.wired,a.work FROM attempts a JOIN work w ON a.work=w.id
  LEFT JOIN candidates c ON c.attempt=a.id ORDER BY a.id`;

export const objects = 'SELECT oid,tree FROM objects ORDER BY rowid';

export const assignments = `SELECT id,attempt,role,target,json_extract(result,'$.status') status
  FROM assignments ORDER BY id`;

export const invocations = `SELECT i.id,a.attempt,t.session,a.role,i.model,i.started,i.ended,i.error IS NOT NULL hasError,
  i.input,i.output,i.cacheRead,i.cacheWrite,i.cost,i.assignment
  FROM invocations i JOIN assignments a ON a.id=i.assignment JOIN attempts t ON t.id=a.attempt
  ORDER BY i.rowid`;

export const verifications = 'SELECT id,attempt,kind,subject,actual,started,ended,audit FROM verifications ORDER BY id';

export const gates = `SELECT v.attempt,g.verification,g.name,g.passed,g.duration durationMs
  FROM gates g JOIN verifications v ON v.id=g.verification ORDER BY g.verification,g.name`;

export const findings = 'SELECT id,attempt,code,paths,obligations FROM findings ORDER BY id';

export const repairs = `SELECT p.finding,w.name,w.generation,p.acceptance,a.acceptance IS NOT NULL applicable,p.work
  FROM packages p JOIN work w ON w.id=p.work LEFT JOIN applicable a USING(acceptance)
  ORDER BY p.finding,w.rowid,p.acceptance`;

export const packages = 'SELECT * FROM package_history ORDER BY assignment,finding';

export const confirmations = 'SELECT * FROM confirmations ORDER BY acceptance,finding';

export const decisions = `SELECT d.id,d.name,d.attempt,d.disposition,a.acceptance IS NOT NULL applicable,
  d.oid,d.tree,d.decided,d.generation,d.plan,d.work FROM decisions d LEFT JOIN applicable a ON a.acceptance=d.id
  ORDER BY d.id`;

export const effects = 'SELECT acceptance,stream FROM effects ORDER BY acceptance,stream';

export const obligations = 'SELECT name,plan FROM obligations ORDER BY plan,name';

export const witnesses = `SELECT w.obligation,w.acceptance,d.disposition,w.verification,v.subject,v.actual,w.plan,
  a.acceptance IS NOT NULL applicable FROM witnesses w JOIN decisions d ON d.id=w.acceptance
  JOIN verifications v ON v.id=w.verification LEFT JOIN applicable a ON a.acceptance=w.acceptance
  ORDER BY w.acceptance,w.obligation`;

export const boundaries = `SELECT b.name,b.acceptance,a.acceptance IS NOT NULL applicable
  FROM boundaries b LEFT JOIN applicable a USING(acceptance) ORDER BY b.acceptance`;

export const members = 'SELECT boundary,acceptance FROM members ORDER BY boundary,acceptance';

export const invalidations = `SELECT i.generation,i.session,
  CASE WHEN r.generation IS NULL THEN 'adopt' WHEN i.selected IS NULL THEN 'rewind' ELSE 'retry' END kind,
  b.name boundary,i.boundary acceptance,i.selected FROM invalidations i JOIN boundaries b ON b.acceptance=i.boundary
  LEFT JOIN recovery_intents r USING(generation) ORDER BY i.generation`;

export const retained = 'SELECT generation,unit,acceptance FROM retained ORDER BY generation,unit';

export const retainedTasks = 'SELECT * FROM retained_tasks ORDER BY generation,unit,task';

export const exports = 'SELECT id,ref,oid,expected,started,ended,error IS NOT NULL hasError FROM exports ORDER BY id';

export const rounds = `SELECT id,generation,boundary,pass,json_extract(manifest,'$.kind') kind
  FROM convergence_rounds ORDER BY id`;

export const shards = `SELECT r.id round,json_extract(s.value,'$.key') key,json_array_length(s.value,'$.files') files,
  json_array_length(s.value,'$.obligations') obligations FROM convergence_rounds r, json_each(r.manifest,'$.shards') s
  WHERE r.boundary<>'oracle' ORDER BY r.id,s.key`;

export const reviews = `SELECT s.round,s.shard,coalesce(json_array_length(json_extract(a.result,'$.findings')),0) findings,s.blockers
  FROM shard_reviews s JOIN assignments a ON a.id=s.assignment`;

export const failures = 'SELECT round,conclusion FROM workspace_failures ORDER BY round';

export const resolutions = `SELECT w.round,w.ordinal,p.outcome FROM workspace_packages w
  JOIN repair_packages p ON p.assignment=w.assignment ORDER BY w.round,w.ordinal`;

export const admissions = 'SELECT attempt,admitted FROM workspace_admissions ORDER BY attempt';

export const limits = 'SELECT session,boundary name FROM convergence_limits UNION ALL SELECT session,name FROM repair_limits';

export const manifest = `SELECT m.attempt,m.ordinal,m.assignment,p.outcome
  FROM repair_manifest m LEFT JOIN repair_packages p ON p.assignment=m.assignment ORDER BY m.attempt,m.ordinal`;

export const attemptFeedback = 'SELECT id,feedback FROM attempts WHERE id IN (SELECT value FROM json_each($ids)) ORDER BY id';

export const attemptAssignments = `SELECT * FROM (SELECT *,ROW_NUMBER() OVER (PARTITION BY attempt ORDER BY id) ordinal FROM (
  SELECT id,attempt,role,json_remove(input,'$.context') input,result FROM assignments
  WHERE attempt IN (SELECT value FROM json_each($ids))))
  WHERE ordinal<=$limit ORDER BY attempt,ordinal`;

export const attemptInvocations = `SELECT * FROM (SELECT *,ROW_NUMBER() OVER (PARTITION BY attempt ORDER BY seq) ordinal FROM (
  SELECT i.rowid seq,i.id,i.assignment,a.attempt,i.model,i.started,i.ended,i.error,i.metadata,i.usage
  FROM invocations i JOIN assignments a ON a.id=i.assignment WHERE a.attempt IN (SELECT value FROM json_each($ids))))
  WHERE ordinal<=$limit ORDER BY attempt,ordinal`;

export const attemptGates = `SELECT * FROM (SELECT *,ROW_NUMBER() OVER (PARTITION BY attempt ORDER BY verification,name) ordinal FROM (
  SELECT v.attempt,g.verification,g.name,g.passed,g.exitCode,g.diagnostics
  FROM gates g JOIN verifications v ON v.id=g.verification WHERE v.attempt IN (SELECT value FROM json_each($ids))))
  WHERE ordinal<=$limit ORDER BY attempt,ordinal`;

export const attemptFindings = `SELECT * FROM (SELECT *,ROW_NUMBER() OVER (PARTITION BY attempt ORDER BY id) ordinal FROM (
  SELECT id,attempt,code,severity,category,message,paths FROM findings
  WHERE attempt IN (SELECT value FROM json_each($ids))))
  WHERE ordinal<=$limit ORDER BY attempt,ordinal`;
