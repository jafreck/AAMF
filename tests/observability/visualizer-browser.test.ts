import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Page } from 'playwright';
import { afterAll, expect, it } from 'vitest';
import { projectRunState } from '../../src/observability/run-state-projector.js';
import { exportRecordedVisualization } from '../../src/observability/visualizer-export.js';
import { MigrationVisualizerServer } from '../../src/observability/visualizer-server.js';
import { RunLedger } from '../../src/workspace/run-ledger.js';
import { makePlan } from '../helpers/migration-scheduling.js';
import { createTestResources, writeWorkspaceFile } from '../helpers/test-resources.js';
import { awaitSignal } from '../helpers/test-signals.js';

const collectCoverage = process.env['AAMF_BROWSER_COVERAGE'] === '1';
const workspace = resolve(import.meta.dirname, '../..');
const instrumentedPages: Awaited<ReturnType<Page['coverage']['stopJSCoverage']>>[] = [];

async function trackCoverage(page: Page, resources: ReturnType<typeof createTestResources>) {
  if (!collectCoverage) return;
  await page.coverage.startJSCoverage({ reportAnonymousScripts: true });
  resources.defer(async () => {
    instrumentedPages.push(await page.coverage.stopJSCoverage());
  });
}

afterAll(async () => {
  if (!collectCoverage) return;
  const [
    { createCoverageMap }, { createContext, createAsync }, { default: v8ToIstanbul }, { parseAstAsync },
  ] = await Promise.all([
    import('@vitest/istanbul-lib-coverage'), import('@vitest/istanbul-lib-report'),
    import('ast-v8-to-istanbul'), import('vitest/node'),
  ]);
  const coverage = createCoverageMap({});
  const prefix = resolve(workspace, 'visualizer/src') + sep;
  for (const scripts of instrumentedPages) {
    const entries = scripts.flatMap(({ source, functions }) => {
      const encoded = source?.match(/\/\/# sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)/)?.[1];
      return source && encoded ? [{ source, functions, encoded }] : [];
    });
    expect(entries, 'expected the source-mapped visualizer script').toHaveLength(1);
    const { source, functions, encoded } = entries[0]!;
    const sourceMap: NonNullable<Parameters<typeof v8ToIstanbul>[0]['sourceMap']> =
      JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    const mapped = await v8ToIstanbul({
      code: source,
      sourceMap: { ...sourceMap, sources: sourceMap.sources.map(path => path === null ? null : resolve(workspace, path)) },
      ast: await parseAstAsync(source),
      coverage: { functions, url: pathToFileURL(resolve(workspace, 'dist/observability/visualizer-ui/client.bundle.js')).href },
    });
    coverage.merge(Object.fromEntries(Object.entries(mapped).filter(([path]) => path.startsWith(prefix))));
  }
  expect(coverage.files()).toContain(resolve(workspace, 'visualizer/src/main.ts'));
  const context = createContext({ dir: 'coverage/client/browser', coverageMap: coverage });
  for (const reporter of ['text-summary', 'json', 'lcovonly'] as const) (await createAsync(reporter)).execute(context);
  const { lines, branches } = coverage.getCoverageSummary();
  expect(lines.pct, 'Chromium line coverage').toBeGreaterThanOrEqual(45);
  expect(branches.pct, 'Chromium branch coverage').toBeGreaterThanOrEqual(30);
});

async function seedDashboard(resources: ReturnType<typeof createTestResources>) {
  const dir = await resources.directory('disk', 'browser-dashboard');
  const ledger = new RunLedger(join(dir, 'run.db'));
  resources.defer(() => ledger.close());
  const plan = makePlan([
    { id: 'alpha', name: 'Alpha unit', targetPath: 'crates/alpha', sourceFiles: ['alpha.c'], dependsOn: [] },
    { id: 'beta', name: 'Beta unit', targetPath: 'crates/beta', sourceFiles: ['beta.c'], dependsOn: ['alpha'] },
  ], []);
  ledger.initRun({ runId: 'browser-smoke', activeCommit: 'commit', planHash: plan.planHash });
  ledger.bindFrozenPlan(0, plan, 'source-fingerprint');
  const stage = ledger.startSpan({ generation: 0, stage: 3, kind: 'stage' });
  resources.defer(() => ledger.endSpan(stage, { status: 'ok' }));
  for (const id of ['one', 'two', 'three']) {
    ledger.upsertObligation(0, { id, kind: 'source-file', unitId: 'alpha', subject: `alpha/${id}.c`, status: 'open' });
  }
  const task = ledger.startSpan({ generation: 0, stage: 3, kind: 'task', unitId: 'beta', parentSpanId: stage });
  ledger.recordInvocation({
    id: 'beta-implementation', spanId: task, unitId: 'beta', generation: 0, stage: 3, role: 'implementer',
    model: 'fixture-model', attempt: 1, inputTokens: 4, cachedTokens: 1, outputTokens: 2,
    durationMs: 66, costUsd: 0.01, transportRetries: 0, status: 'ok', createdAt: '2026-01-01T00:00:00.000Z',
  });
  ledger.endSpan(task, { status: 'ok' });
  return { dir, ledger };
}

function node(page: Page, id: string) {
  return page.locator(`.dag-node[data-node-id="${id}"]`);
}

it('boots the live visualizer, pages real ledger activity and ignores a delayed page after revision', async ({ onTestFinished }) => {
  const resources = createTestResources();
  onTestFinished(() => resources.cleanup());
  const { dir, ledger } = await seedDashboard(resources);
  const server = new MigrationVisualizerServer({ stateDir: dir, port: 0, pollIntervalMs: 20 });
  const { url } = await server.start();
  resources.defer(() => server.close());
  const browser = await chromium.launch();
  resources.defer(() => browser.close());
  const page = await browser.newPage();
  await trackCoverage(page, resources);
  page.setDefaultTimeout(5000);
  const errors: Error[] = [];
  page.on('pageerror', error => errors.push(error));

  const parked = Promise.withResolvers<void>();
  const deliver = Promise.withResolvers<void>();
  let pageRequests = 0;
  await page.route('**/api/inspect/unit/alpha?*', async route => {
    const request = new URL(route.request().url());
    request.searchParams.set('limit', '1');
    const response = await route.fetch({ url: request.href, timeout: 5000 });
    const body = await response.text();
    if (request.searchParams.has('cursor') && ++pageRequests === 2) {
      parked.resolve();
      await deliver.promise;
    }
    await route.fulfill({ status: response.status(), contentType: 'application/json', body });
  });
  try {
    await page.goto(url);
    await node(page, 'alpha').click();
    const more = page.getByRole('button', { name: 'More activity' });
    await page.getByText('Obligations (1)', { exact: true }).waitFor();
    await more.click();
    await page.getByText('Obligations (2)', { exact: true }).waitFor();
    await more.click();
    await awaitSignal(parked.promise, 'the second inspector page to be held at the old revision');

    const refresh = page.waitForResponse(async response => {
      if (new URL(response.url()).pathname !== '/api/snapshot' || !response.ok()) return false;
      const body = await response.json() as { snapshot: { revision: number } };
      return body.snapshot.revision === ledger.getRevision()?.revision;
    });
    const oldRevision = ledger.getRevision()?.revision;
    ledger.upsertObligation(0, { id: '00-new', kind: 'source-file', unitId: 'alpha', subject: 'alpha/new.c', status: 'open' });
    await refresh;
    const inspector = page.locator('#inspector');
    const obligations = inspector.getByText('Obligations (1)', { exact: true });
    await obligations.click();
    const updatedSubject = inspector.locator('.finding-row').filter({ hasText: 'alpha/new.c' });
    await updatedSubject.waitFor();
    const released = page.waitForResponse(response => {
      const request = new URL(response.url());
      return request.pathname === '/api/inspect/unit/alpha' && request.searchParams.has('cursor');
    });
    deliver.resolve();
    expect(await (await released).json()).toMatchObject({ id: 'alpha', revision: oldRevision });
    expect(await obligations.isVisible()).toBe(true);
    expect(await updatedSubject.isVisible()).toBe(true);
    expect(await inspector.locator('.inspector-title').textContent()).toBe('Alpha unit');
    await node(page, 'beta').click();
    await inspector.locator('.inspector-title').filter({ hasText: 'Beta unit' }).waitFor();
    expect(errors).toEqual([]);
  } finally {
    deliver.resolve();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

it('boots and navigates an offline HTML export without making ledger requests', async ({ onTestFinished }) => {
  const resources = createTestResources();
  onTestFinished(() => resources.cleanup());
  const { dir } = await seedDashboard(resources);
  const snapshot = await projectRunState(dir);
  expect(snapshot?.runId).toBe('browser-smoke');
  await writeWorkspaceFile(dir, 'dashboard.html', await exportRecordedVisualization(snapshot!, dir));
  const browser = await chromium.launch();
  resources.defer(() => browser.close());
  const page = await browser.newPage({ offline: true });
  await trackCoverage(page, resources);
  page.setDefaultTimeout(5000);
  const errors: Error[] = [];
  const requests: string[] = [];
  page.on('pageerror', error => errors.push(error));
  page.on('request', request => {
    if (/^https?:/.test(request.url())) requests.push(request.url());
  });
  await page.goto(pathToFileURL(join(dir, 'dashboard.html')).href);
  await node(page, 'alpha').click();
  await page.getByText('Obligations (3)', { exact: true }).waitFor();
  await node(page, 'beta').click();
  expect(await page.locator('.inspector-title').textContent()).toBe('Beta unit');
  await page.getByRole('button', { name: 'Timeline', exact: true }).click();
  await page.getByRole('button', { name: 'Compilation Units' }).click();
  await page.locator('.gantt-row[data-inspect-id="beta"]').getByText('Beta unit', { exact: true }).waitFor();

  await page.getByRole('button', { name: 'History', exact: true }).click();
  await page.getByRole('button', { name: 'Invocations Explorer (1)', exact: true }).click();
  const search = page.locator('#hist-inv-search');
  const invocation = page.locator('[data-open-output="beta-implementation"]');
  await search.fill('not-in-the-export');
  await page.getByText('No matching invocations.', { exact: true }).waitFor();
  await search.fill('fixture-model');
  await invocation.click();
  await page.getByText('Raw evidence not included in this export.', { exact: true }).waitFor();
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});
