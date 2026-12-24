import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { binding, canonical, digest, pinVerificationTools, planProfile, sessionSettings, verificationProfile, type Spec } from '../spec.ts';
import { parseJson, recoveryIntentPayload } from './json-types.ts';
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
    if (identity.planning !== planning && db.prepare("SELECT 1 FROM plan_revisions WHERE kind='proposal'").get()) {
      throw new Error('Migration plan configuration changed');
    }
    const planDecision = db.prepare(`SELECT d.id FROM decisions d JOIN work_items w ON w.id=d.work
      WHERE d.active=1 AND w.name='plan' ORDER BY d.id DESC LIMIT 1`).get();
    const snapshot = planDecision
      ? db.prepare("SELECT inputs_json FROM plan_revisions WHERE acceptance=? AND kind='proposal'").get(planDecision.id)
      : undefined;
    const pendingRow = db.prepare("SELECT payload_json FROM operator_log WHERE kind='recovery_intent' AND status IS NULL").get();
    const pendingIntent = pendingRow ? parseJson(pendingRow.payload_json, recoveryIntentPayload) : undefined;
    const pendingBoundaryName = pendingIntent
      ? db.prepare('SELECT boundary FROM decisions WHERE id=?').get(pendingIntent.boundary)?.boundary
      : undefined;
    const replanning = rewindName === 'init' || pendingBoundaryName === 'init';
    if (snapshot?.inputs_json && !replanning) {
      const parsed = z.object({ requirements: z.unknown(), guidance: z.unknown() }).parse(JSON.parse(String(snapshot.inputs_json)));
      if (canonical(parsed.requirements) !== requirements) {
        throw new Error('Migration requirements changed; rewind to init before continuing');
      }
      if (canonical(parsed.guidance) !== guidance) {
        throw new Error('Migration planning guidance changed; rewind to init before continuing');
      }
    }
    const affected = identity.profile !== profile && db.prepare('SELECT 1 FROM verifications').get();
    if (pendingIntent ? pendingIntent.profile !== profile : affected && rewindName !== 'init' && rewindName !== 'plan') {
      throw new Error('Verification profile changed; rewind to init or plan before continuing');
    }
    const now = Date.now();
    db.prepare("UPDATE sessions SET outcome='interrupted',interruptedAt=? WHERE outcome IS NULL").run(now);
    db.exec("UPDATE attempts SET outcome='interrupted' WHERE outcome IS NULL");
    db.exec("UPDATE invocations SET error='interrupted' WHERE ended IS NULL AND error IS NULL");
    db.prepare('INSERT INTO sessions(id,started,settings,profile,planning) VALUES(?,?,?,?,?)')
      .run(session, now, settings, profile, planning);
    db.prepare('UPDATE run SET owner=?,planning=?,profile=?').run(session, planning, affected ? identity.profile : profile);
    return { db, session, runId: String(identity.id), generation: Number(identity.generation), profile };
  });
}

export function finish(writer: Writer, outcome: string, error?: string) {
  write(writer, db => {
    db.prepare('UPDATE attempts SET outcome=?,ended=?,feedback=? WHERE session=? AND outcome IS NULL')
      .run(outcome === 'cancelled' ? 'interrupted' : 'error', Date.now(), error ?? null, writer.session);
    db.prepare('UPDATE sessions SET ended=?,outcome=?,error=? WHERE id=?')
      .run(Date.now(), outcome, error ?? null, writer.session);
    db.exec('UPDATE run SET owner=NULL');
  });
}
