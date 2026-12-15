import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

interface ParsedDemoCli {
  help: boolean;
  primaryUrl?: string;
  secondaryUrl?: string;
  unitId?: string;
  outDir?: string;
  chromePath?: string | null;
  webpWidth?: number;
  webpFps?: number;
  webpQuality?: number;
  skipWebp?: boolean;
  bootstrap?: boolean;
  upload?: boolean;
  repo?: string;
  releaseTag?: string;
}

interface DemoGeneratorModule {
  DEFAULT_PRIMARY_URL: string;
  DEFAULT_SECONDARY_URL: string;
  DEFAULT_UNIT_ID: string;
  DEFAULT_REPO: string;
  DEFAULT_RELEASE_TAG: string;
  parseCli(argv?: string[]): ParsedDemoCli;
  formatHelp(): string;
  detectChromePath(
    explicitPath: string | null,
    env?: Record<string, string | undefined>,
    existsSync?: (p: string) => boolean,
  ): string | null;
  chooseFocusUnit(
    units: Array<{ unitId?: string; id?: string; dependsOn?: string[]; totalTasks?: number }>,
    preferredUnitId?: string,
  ): string;
  formatProjectTitle(projectName: string): { label: string; migration: string };
  buildIntroHtml(
    primary: { projectName: string; unitsTotal: number; tasksTotal: number },
    secondary: { projectName: string; unitsTotal: number; tasksTotal: number },
  ): string;
  buildTransitionHtml(secondary: {
    projectName: string;
    unitsTotal: number;
    tasksTotal: number;
    tasksCompleted: number;
  }): string;
}

const SCRIPT_PATH = path.resolve(import.meta.dirname, '../../scripts/generate-demo.mjs');

describe('scripts/generate-demo.mjs', () => {
  let mod: DemoGeneratorModule;

  beforeAll(async () => {
    mod = (await import(pathToFileURL(SCRIPT_PATH).href)) as DemoGeneratorModule;
  });

  it('parses defaults and supports both generic and project-specific URL flags', () => {
    const defaults = mod.parseCli([]);
    expect(defaults.help).toBe(false);
    expect(defaults.primaryUrl).toBe(mod.DEFAULT_PRIMARY_URL);
    expect(defaults.secondaryUrl).toBe(mod.DEFAULT_SECONDARY_URL);
    expect(defaults.unitId).toBe(mod.DEFAULT_UNIT_ID);
    expect(defaults.webpWidth).toBe(1280);
    expect(defaults.webpFps).toBe(10);
    expect(defaults.webpQuality).toBe(76);

    const withGeneric = mod.parseCli([
      '--primary-url', 'http://127.0.0.1:5001',
      '--secondary-url', 'http://127.0.0.1:5002',
      '--unit-id', 'my-unit',
      '--webp-width', '960',
      '--webp-fps', '12',
      '--webp-quality', '80',
      '--bootstrap',
      '--upload',
    ]);
    expect(withGeneric.primaryUrl).toBe('http://127.0.0.1:5001/');
    expect(withGeneric.secondaryUrl).toBe('http://127.0.0.1:5002/');
    expect(withGeneric.unitId).toBe('my-unit');
    expect(withGeneric.webpWidth).toBe(960);
    expect(withGeneric.webpFps).toBe(12);
    expect(withGeneric.webpQuality).toBe(80);
    expect(withGeneric.bootstrap).toBe(true);
    expect(withGeneric.upload).toBe(true);

    const withAliases = mod.parseCli([
      '--coreclr-url', 'http://localhost:6100',
      '--sqlite-url', 'http://localhost:6200',
    ]);
    expect(withAliases.primaryUrl).toBe('http://localhost:6100/');
    expect(withAliases.secondaryUrl).toBe('http://localhost:6200/');
  });

  it('rejects invalid URLs and out-of-range WebP parameters', () => {
    expect(() => mod.parseCli(['--primary-url', 'ftp://127.0.0.1:4177'])).toThrow(/http: or https:/);
    expect(() => mod.parseCli(['--secondary-url', 'not-a-url'])).toThrow(/Invalid URL/);
    expect(() => mod.parseCli(['--webp-quality', '150'])).toThrow(/--webp-quality/);
    expect(() => mod.parseCli(['--webp-fps', '0'])).toThrow(/--webp-fps/);
    expect(() => mod.parseCli(['--webp-width', '100'])).toThrow(/--webp-width/);
  });

  it('selects preferred unit when present and falls back to richest dependent unit otherwise', () => {
    const units = [
      { unitId: 'leaf-base', dependsOn: [], totalTasks: 5 },
      { unitId: 'mid-core', dependsOn: ['leaf-base'], totalTasks: 24 },
      { unitId: 'tiny-dep', dependsOn: ['leaf-base'], totalTasks: 3 },
    ];
    expect(mod.chooseFocusUnit(units, 'tiny-dep')).toBe('tiny-dep');
    expect(mod.chooseFocusUnit(units, 'missing-unit')).toBe('mid-core');
  });

  it('detects explicit or environment Chrome path and fails clearly on missing explicit path', () => {
    expect(mod.detectChromePath('/custom/chrome', {}, (p) => p === '/custom/chrome')).toBe('/custom/chrome');
    expect(() => mod.detectChromePath('/missing/chrome', {}, () => false)).toThrow(/does not exist/);
    expect(
      mod.detectChromePath(null, { CHROME_PATH: '/env/chrome' }, (p) => p === '/env/chrome'),
    ).toBe('/env/chrome');
    expect(mod.detectChromePath(null, {}, () => false)).toBeNull();
  });

  it('renders escaped intro and transition HTML cards', () => {
    const intro = mod.buildIntroHtml(
      { projectName: 'coreclr-to-rust', unitsTotal: 36, tasksTotal: 496 },
      { projectName: 'custom<proj>', unitsTotal: 5, tasksTotal: 20 },
    );
    expect(intro).toContain('CoreCLR');
    expect(intro).toContain('36 Units · 496 Tasks');
    expect(intro).toContain('custom&lt;proj&gt;');

    const transition = mod.buildTransitionHtml({
      projectName: 'sqlite-to-rust',
      unitsTotal: 13,
      tasksTotal: 114,
      tasksCompleted: 114,
    });
    expect(transition).toContain('SQLite · C → Rust');
    expect(transition).toContain('114 / 114 tasks complete across 13 units');
  });

  it('prints usage and exits 0 when invoked with --help', () => {
    const out = execFileSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8' });
    expect(out).toContain('Usage: node scripts/generate-demo.mjs');
    expect(out).toContain('--bootstrap');
    expect(out).toContain('--upload');
  });
});
