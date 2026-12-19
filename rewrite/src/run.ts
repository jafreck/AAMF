import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { PriorityWorkerPool } from '@cadre-dev/framework/flow';
import { z } from 'zod';
import { createDispatch } from './agents/index.ts';
import { indexSource, releaseSource } from './knowledge/index.ts';
import { language } from './languages/index.ts';
import { execute, type Stop } from './migration/stages.ts';
import type { Spec } from './spec.ts';
import { invalidate } from './state/accept.ts';
import { accepted, frozen, objects, required, revision } from './state/facts.ts';
import { atomic, claim, finish, hash, open } from './state/schema.ts';
import { captureBaseline, createVerify } from './verification/index.ts';
import { lock, openGit } from './workspace/index.ts';
import type { Dispatch, Verify } from './contracts.ts';

export type Action = { rewind: string } | { retry: string } | 'run' | 'resume';
export const database = (spec: Spec) => join(spec.pipeline.stateDir, 'run.db');

export async function migrate(spec: Spec, action: Action, until: Stop, signal: AbortSignal,
  adapters: { index?: typeof indexSource; dispatch?: Dispatch; verify?: Verify } = {}) {
  const release = await lock(spec);
  try {
    const file = database(spec);
    if (action !== 'run' && !existsSync(file)) throw new Error('No run to resume');
    using db = open(file);
    const exists = db.prepare('SELECT id FROM run').get();
    if (action === 'run' && exists) throw new Error('Run exists; use resume');
    if (action !== 'run' && !exists) throw new Error('No run to resume');
    let writer = claim(db, spec);
    try {
      const git = await openGit(spec, writer.runId);
      const pins = objects(db);
      for (const pin of pins) await git.check(pin);
      await git.sweep(pins.map(p => p.commit));
      const source = await (adapters.index ?? indexSource)(spec, signal);
      try {
        const row = db.prepare('SELECT * FROM sources').get();
        let baseline: string | undefined;
        if (row) {
          if (row.fingerprint !== source.fingerprint) throw new Error('Source identity changed');
          if (row.digest !== hash({ fingerprint: source.fingerprint, baseline: row.baseline })) throw new Error('Invalid oracle binding');
          if (spec.oracle) baseline = z.string().min(1).parse(row.baseline);
          if (accepted(db, 'plan')) frozen(db);
        } else if (spec.oracle) {
          baseline = await captureBaseline(spec, { cwd: source.root, sourceRoot: source.root, signal });
        }
        const dispatch = adapters.dispatch ?? createDispatch(spec, language(spec, spec.target.language).hints);
        signal.throwIfAborted();
        if (typeof action === 'object') writer = invalidate(writer, action);
        const head = await execute({
          spec, writer, git, dispatch, source, baseline, verify: adapters.verify ?? createVerify(spec),
          pool: new PriorityWorkerPool(spec.agents.concurrency),
        }, until, signal);
        finish(writer, head.name === 'final' ? 'completed' : 'paused');
        return head;
      } finally {
        await releaseSource(source);
      }
    } catch (error) {
      if (db.prepare('SELECT 1 FROM run WHERE owner=?').get(writer.session)) {
        finish(writer, signal.aborted ? 'cancelled' : 'failed', String(error));
      }
      throw error;
    }
  } finally {
    await release();
  }
}

export async function deliver(spec: Spec, source: string, ref: string, expected?: string) {
  const release = await lock(spec);
  try {
    if (!existsSync(database(spec))) throw new Error('No run to export');
    const db = open(database(spec));
    try {
      const owner = db.prepare('SELECT id FROM run WHERE config=?').get(hash(spec));
      if (!owner) throw new Error('No matching run');
      const git = await openGit(spec, z.string().parse(owner.id));
      const target = source === 'head' || source.startsWith('unit:') ? required(db, source)
        : revision(db, z.number().parse(db.prepare(`SELECT acceptance FROM boundaries JOIN applicable USING(acceptance)
            WHERE name=? ORDER BY acceptance DESC LIMIT 1`).get(source.replace(/^safe:/, ''))?.acceptance));
      await git.check(target);
      const id = atomic(db, () => db.prepare('INSERT INTO exports(oid,ref,expected,started) VALUES(?,?,?,?)')
        .run(target.commit, ref, expected ?? null, Date.now()).lastInsertRowid);
      try {
        await git.exportRef(target, ref, expected);
      } catch (error) {
        atomic(db, () => db.prepare('UPDATE exports SET ended=?,error=? WHERE id=?').run(Date.now(), String(error), id));
        throw error;
      }
      atomic(db, () => db.prepare('UPDATE exports SET ended=? WHERE id=?').run(Date.now(), id));
      return target;
    } finally {
      db.close();
    }
  } finally {
    await release();
  }
}
