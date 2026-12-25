import { write, type Writer } from '../../src/state/schema.ts';
import type { Statements } from '../../src/state/transaction.ts';

function addObject(db: Statements, oid: string, tree: string) {
  db.prepare('INSERT INTO objects(oid,tree) VALUES(?,?)').run(oid, tree);
}

function addWork(db: Statements, id: string, generation: number, stage: number, name: string, stream: string, policy: string) {
  db.prepare('INSERT INTO work VALUES(?,?,?,?,?,NULL,NULL,NULL,?,?,?)')
    .run(id, generation, stage, name, stream, policy, '[]', 'profile');
}

function addAttempt(
  db: Statements,
  id: number,
  work: string,
  session: string,
  started: number,
  ended: number | null,
  outcome: string | null,
  feedback: string | null,
  authored: string | null,
) {
  db.prepare('INSERT INTO attempts(id,work,session,started,ended,outcome,feedback,authored) VALUES(?,?,?,?,?,?,?,?)')
    .run(id, work, session, started, ended, outcome, feedback, authored);
}

function addAcceptance(db: Statements, id: number, attempt: number, disposition: string, oid: string, decided: number, request: string) {
  db.prepare('INSERT INTO acceptances(id,attempt,disposition,oid,decided,command,request) VALUES(?,?,?,?,?,?,?)')
    .run(id, attempt, disposition, oid, decided, `c${id}`, request);
}

function addVerification(db: Statements, id: number, attempt: number, kind: string, subject: string, actual: string, started: number, ended: number) {
  db.prepare('INSERT INTO verifications(id,attempt,kind,subject,actual,started,ended,profile) VALUES(?,?,?,?,?,?,?,?)')
    .run(id, attempt, kind, subject, actual, started, ended, 'profile');
}

function addGate(db: Statements, verification: number, name: string, passed: number, diagnostics: string, duration: number, exitCode: number | null = null) {
  db.prepare('INSERT INTO gates(verification,name,passed,diagnostics,duration,exitCode) VALUES(?,?,?,?,?,?)')
    .run(verification, name, passed, diagnostics, duration, exitCode);
}

export function seedAcceptedStreams(writer: Writer, plan: unknown) {
  const encoded = JSON.stringify(plan);
  write(writer, db => {
    db.prepare('INSERT INTO sources(fingerprint,baseline,digest) VALUES(?,NULL,?)').run('src', 'digest');
    addObject(db, 'main', 'tree');
    addObject(db, 'feature', 'pure');
    addObject(db, 'wired', 'actual');
    addWork(db, 'p', 1, 1, 'plan', 'head', 'plan');
    addWork(db, 't', 1, 3, 'task:a', 'private:unit', 'task');
    addWork(db, 'x', 2, 1, 'plan', 'head', 'plan');
    addAttempt(db, 1, 'p', writer.session, 1, 2, 'accepted', null, 'main');
    addAttempt(db, 2, 't', writer.session, 3, 4, 'accepted', null, 'feature');
    addAttempt(db, 3, 'x', writer.session, 5, 6, 'accepted', null, 'wired');
    addAcceptance(db, 1, 1, 'administrative', 'main', 2, 'r1');
    addAcceptance(db, 2, 2, 'retain', 'feature', 4, 'r2');
    addAcceptance(db, 3, 3, 'administrative', 'wired', 6, 'r3');
    db.prepare('INSERT INTO effects(acceptance,stream) VALUES(?,?)').run(1, 'head');
    db.prepare('INSERT INTO effects(acceptance,stream) VALUES(?,?)').run(2, 'private:unit');
    db.prepare('INSERT INTO effects(acceptance,stream) VALUES(?,?)').run(3, 'head');
    db.prepare('INSERT INTO applicable(acceptance) VALUES(?)').run(1);
    db.prepare('INSERT INTO applicable(acceptance) VALUES(?)').run(2);
    db.prepare('INSERT INTO candidates(attempt,oid,wired) VALUES(?,?,?)').run(2, 'feature', 'wired');
    addVerification(db, 1, 2, 'audit', 'pure', 'actual', 3, 4);
    addGate(db, 1, 'audit', 1, 'PRIVATE', 12);
    db.prepare('INSERT INTO exports(id,oid,ref,started) VALUES(?,?,?,?)').run(1, 'main', 'refs/heads/result', 1);
    db.prepare('INSERT INTO dependencies(work,stream,version) VALUES(?,?,?)').run('t', 'head', 1);
    db.prepare('INSERT INTO plans(id,source,definition,attempt) VALUES(?,?,?,?)').run('current', 'src', encoded, 1);
    db.prepare('INSERT INTO plans(id,source,definition,attempt) VALUES(?,?,?,?)').run('obsolete', 'src', encoded, 3);
    db.prepare('UPDATE work SET plan=? WHERE id=?').run('current', 't');
    db.prepare('INSERT INTO obligations(plan,name,description) VALUES(?,?,?)').run('current', 'rule', 'PRIVATE');
    db.prepare('INSERT INTO obligations(plan,name,description) VALUES(?,?,?)').run('obsolete', 'rule', 'PRIVATE');
    db.prepare('INSERT INTO witnesses(acceptance,plan,obligation,verification) VALUES(?,?,?,?)').run(2, 'current', 'rule', 1);
  });
}

export function seedPrivateUsage(writer: Writer, endedSession: string) {
  write(writer, db => {
    addWork(db, 'w', 1, 4, 'oracle', 'head', 'workspace');
    addAttempt(db, 1, 'w', endedSession, 1, 2, 'failed', 'PRIVATE', null);
    addAttempt(db, 2, 'w', writer.session, 3, null, null, null, null);
    db.prepare('INSERT INTO assignments(id,attempt,role,target,input,result) VALUES(?,?,?,?,?,?)')
      .run(1, 1, 'auditor', 'tree', 'PRIVATE', JSON.stringify({ status: 'failed', summary: 'PRIVATE' }));
    db.prepare('INSERT INTO assignments(id,attempt,role,target,input,result) VALUES(?,?,?,?,?,NULL)')
      .run(2, 2, 'resolver', 'tree', 'PRIVATE');
    db.prepare('INSERT INTO invocations(id,assignment,started,ended,model,prefix,prompt,input,output,cacheRead,cacheWrite,cost,error) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,?,?)')
      .run('a', 1, 1, 2, '</script><script>alert(1)</script>', 'PRIVATE', 'PRIVATE', 100, 12, 70, 0.2, 'PRIVATE');
    db.prepare('INSERT INTO invocations(id,assignment,started,ended,model,prefix,prompt) VALUES(?,?,?,NULL,?,?,?)')
      .run('b', 2, 3, 'model', 'PRIVATE', 'PRIVATE');
    db.prepare('INSERT INTO findings(id,attempt,code,message,paths,obligations,evidence) VALUES(?,?,?,?,?,?,?)')
      .run(1, 1, 'bad', 'PRIVATE', '["file"]', '[]', 'PRIVATE');
    db.prepare('INSERT INTO repairs(work,finding,alias) VALUES(?,?,?)').run('w', 1, 'finding-1');
  });
}

export function seedRestarts(writer: Writer) {
  write(writer, db => {
    addObject(db, 'o', 'tree');
    addWork(db, 'w', 1, 2, 'skeleton', 'head', 'scaffold');
    addAttempt(db, 1, 'w', writer.session, 1, 2, 'accepted', null, 'o');
    addAttempt(db, 2, 'w', writer.session, 3, 4, 'accepted', null, 'o');
    addAcceptance(db, 1, 1, 'publish', 'o', 2, 'r1');
    addAcceptance(db, 2, 2, 'publish', 'o', 4, 'r2');
    db.prepare('INSERT INTO boundaries(acceptance,name,parent) VALUES(?,?,NULL)').run(1, 'skeleton');
    db.prepare('INSERT INTO boundaries(acceptance,name,parent) VALUES(?,?,?)').run(2, 'cut:u', 1);
    db.prepare('INSERT INTO recovery_intents VALUES(?,?,NULL,?,?,?, ?,NULL)')
      .run(2, 1, writer.session, 1, 'profile', 'installed');
    db.prepare('INSERT INTO recovery_intents VALUES(?,?,?,?,?,?,?,NULL)')
      .run(3, 1, 'task:a', writer.session, 1, 'profile', 'installed');
    db.prepare('INSERT INTO invalidations(generation,boundary,selected,session) VALUES(?,?,NULL,?)')
      .run(2, 1, writer.session);
    db.prepare('INSERT INTO invalidations(generation,boundary,selected,session) VALUES(?,?,?,?)')
      .run(3, 1, 'task:a', writer.session);
    db.prepare('INSERT INTO invalidations(generation,boundary,selected,session) VALUES(?,?,?,?)')
      .run(4, 2, 'adopt:u', writer.session);
  });
}

export function seedPrivateDetail(writer: Writer) {
  write(writer, db => {
    addObject(db, 'main', 'tree');
    addObject(db, 'feature', 'pure');
    addObject(db, 'wired', 'actual');
    addWork(db, 'w', 1, 4, 'oracle', 'head', 'workspace');
    addAttempt(db, 1, 'w', writer.session, 1, 2, 'failed', 'FEEDBACK', null);
    db.prepare('INSERT INTO assignments(id,attempt,role,target,input,result) VALUES(?,?,?,?,?,?)')
      .run(1, 1, 'resolver', 'tree', '{"task":"BRIEF","context":"HIDDEN"}', '{"status":"failed"}');
    db.prepare('INSERT INTO invocations(id,assignment,started,ended,model,prefix,prompt,input,output,cost,error,metadata,usage) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('a', 1, 1, 2, 'model', 'p', 'q', 1, 2, 0.1, 'BOOM', '{"retries":2}', '{"turns":3}');
    db.prepare('INSERT INTO candidates(attempt,oid,wired) VALUES(?,?,?)').run(1, 'feature', 'wired');
    addVerification(db, 1, 1, 'oracle', 'pure', 'actual', 1, 2);
    db.prepare('INSERT INTO findings(id,attempt,code,message,paths,obligations,severity) VALUES(?,?,?,?,?,?,?)')
      .run(1, 1, 'bad', 'MESSAGE', '["a.ts"]', '[]', 'high');
    addGate(db, 1, 'test', 0, 'x'.repeat(40_000), 5, 1);
    addAttempt(db, 2, 'w', writer.session, 3, 4, 'failed', null, null);
    for (let id = 10; id < 16; id++) {
      db.prepare('INSERT INTO findings(id,attempt,code,message,paths,obligations) VALUES(?,?,?,?,?,?)')
        .run(id, 2, `noisy-${id}`, 'y'.repeat(40_000), '[]', '[]');
    }
  });
}
