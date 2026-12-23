import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { binding, canonical, digest, pinVerificationTools, planProfile, sessionSettings, verificationProfile, type Spec } from '../spec.ts';
import { atomic, write, type Writer } from './transaction.ts';

function isSpec(config: unknown): config is Spec {
  return !!config && typeof config === 'object' && 'projectName' in config && 'pipeline' in config && 'agents' in config;
}

export function configDigest(config: unknown) {
  return digest('aamf/config/v1', isSpec(config) ? binding(config) : config);
}

export function claim(db: DatabaseSync, config: unknown, rewindName?: string): Writer {
  if (isSpec(config)) pinVerificationTools(config);
  const key = configDigest(config);
  const profile = isSpec(config) ? verificationProfile(config) : key;
  const planning = isSpec(config) ? planProfile(config) : key;
  const settings = JSON.stringify(isSpec(config) ? sessionSettings(config) : {});
  const requirements = isSpec(config) ? canonical(config.requirements) : key;
  const guidance = isSpec(config) ? canonical(config.guidance) : key;
  return atomic(db, () => {
    const session = randomUUID();
    if (!db.prepare('SELECT 1 FROM run').get()) {
      db.prepare('INSERT INTO run(id,config,profile,planning) VALUES(?,?,?,?)').run(randomUUID(), key, profile, planning);
    }
    const identity = db.prepare('SELECT * FROM run WHERE config=?').get(key);
    if (!identity) throw new Error('Migration configuration changed');
    const replanning = rewindName === 'init' || !!db.prepare(`SELECT 1 FROM recovery_intents r
      JOIN boundaries b ON b.acceptance=r.boundary WHERE r.outcome IS NULL AND b.name='init'`).get();
    const reskeleton = rewindName === 'plan' || !!db.prepare(`SELECT 1 FROM recovery_intents r
      JOIN boundaries b ON b.acceptance=r.boundary WHERE r.outcome IS NULL AND b.name='plan'`).get();
    const proposalChanged = identity.planning !== planning && !!db.prepare('SELECT 1 FROM proposals').get();
    if (proposalChanged && !replanning && !reskeleton) {
      throw new Error('Migration plan configuration changed; rewind to init or plan before continuing');
    }
    const snapshot = db.prepare(`SELECT i.requirements,i.guidance FROM plan_inputs i
      JOIN slots s ON s.acceptance=i.acceptance WHERE s.name='plan'`).get();
    if (snapshot && !replanning) {
      if (canonical(JSON.parse(String(snapshot.requirements))) !== requirements) {
        throw new Error('Migration requirements changed; rewind to init before continuing');
      }
      if (canonical(JSON.parse(String(snapshot.guidance))) !== guidance) {
        throw new Error('Migration planning guidance changed; rewind to init before continuing');
      }
    }
    const pending = db.prepare('SELECT profile FROM recovery_intents WHERE outcome IS NULL').get();
    const affected = identity.profile !== profile && db.prepare('SELECT 1 FROM verifications').get();
    if (pending ? pending.profile !== profile : affected && rewindName !== 'init' && rewindName !== 'plan') {
      throw new Error('Verification profile changed; rewind to init or plan before continuing');
    }
    const now = Date.now();
    db.prepare("UPDATE sessions SET outcome='interrupted',interruptedAt=? WHERE outcome IS NULL").run(now);
    db.exec("UPDATE attempts SET outcome='interrupted' WHERE outcome IS NULL");
    db.exec("UPDATE invocations SET error='interrupted' WHERE ended IS NULL AND error IS NULL");
    db.prepare('INSERT INTO sessions(id,started,settings,profile,planning) VALUES(?,?,?,?,?)')
      .run(session, now, settings, profile, planning);
    db.prepare('UPDATE run SET owner=?,planning=?,profile=?').run(
      session, proposalChanged ? identity.planning : planning, affected ? identity.profile : profile,
    );
    return { db, session, runId: String(identity.id), generation: Number(identity.generation), profile };
  });
}

export function finish(writer: Writer, outcome: string, error?: string) {
  write(writer, db => {
    db.prepare(`UPDATE attempts SET outcome=?,ended=?,feedback=? WHERE session=? AND outcome IS NULL`)
      .run(outcome === 'cancelled' ? 'interrupted' : 'error', Date.now(), error ?? null, writer.session);
    db.prepare('UPDATE sessions SET ended=?,outcome=?,error=? WHERE id=?')
      .run(Date.now(), outcome, error ?? null, writer.session);
    db.exec('UPDATE run SET owner=NULL');
  });
}
