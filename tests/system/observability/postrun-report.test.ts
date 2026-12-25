import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { writeSessionReport } from '../../../src/run.ts';
import { schema } from '../../../src/spec.ts';
import { finish } from '../../../src/state/schema.ts';
import { fixture } from '../../shared/ledger.ts';

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

it('writes post-run JSON and Markdown summaries keyed by session id', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aamf-report-'));
  dirs.push(root);
  const spec = schema.parse({
    projectName: 'report-test',
    source: { path: join(root, 'source'), language: 'c' },
    target: { outputPath: join(root, 'target'), language: 'rust' },
    pipeline: { stateDir: join(root, 'state') },
  });
  const { db, writer } = fixture();
  finish(writer, 'failed', 'sample failure');
  const directory = await writeSessionReport(spec, db, writer.session);
  const json = JSON.parse(await readFile(join(directory, `${writer.session}.json`), 'utf8'));
  const md = await readFile(join(directory, `${writer.session}.md`), 'utf8');
  expect(json.id).toBe(writer.runId);
  expect(json.sessions[0].outcome).toBe('failed');
  expect(md).toContain(`# AAMF run ${writer.runId}`);
});
