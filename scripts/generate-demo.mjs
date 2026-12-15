#!/usr/bin/env node
/**
 * Reproducible AAMF Migration Visualizer demo generator.
 *
 * Records a self-contained ~36s walkthrough across two live AAMF Migration
 * Visualizer instances using Playwright `page.screencast`, then produces:
 *   - aamf-migration-demo.webm (VP9, 1536x864)
 *   - aamf-migration-demo.mp4  (H.264 yuv420p +faststart, 1536x864)
 *   - aamf-migration-demo.webp (animated WebP, 1280x720, 10 fps, <5 MB for README)
 *
 * Prerequisites:
 *   - Node.js 24+
 *   - ffmpeg (`brew install ffmpeg`)
 *   - img2webp (`brew install webp`) — only needed unless `--skip-webp` is passed
 *   - playwright-core + Playwright's ffmpeg helper (auto-installed with `--bootstrap`)
 *   - Two running `aamf visualize` servers (default ports 4177 and 4176)
 */

import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_PRIMARY_URL = 'http://127.0.0.1:4177/';
export const DEFAULT_SECONDARY_URL = 'http://127.0.0.1:4176/';
export const DEFAULT_UNIT_ID = 'clr-jit-core';
export const DEFAULT_REPO = 'jafreck/AAMF';
export const DEFAULT_RELEASE_TAG = 'demo-assets';
export const VIEWPORT = { width: 1536, height: 864 };
const TOTAL_ESTIMATED_MS = 37000;

export function formatHelp() {
  return `Usage: node scripts/generate-demo.mjs [options]

Options:
  --primary-url <url>     Primary visualizer URL (Stage 1 / Stage 3 / Timeline)
                          [alias: --coreclr-url, default: ${DEFAULT_PRIMARY_URL}]
  --secondary-url <url>   Secondary visualizer URL (completed Stage 3 / Stage 4)
                          [alias: --sqlite-url, default: ${DEFAULT_SECONDARY_URL}]
  --unit-id <id>          Compilation unit ID to highlight and drill into
                          [default: ${DEFAULT_UNIT_ID} (auto-falls back if absent)]
  --out-dir <dir>         Output directory for .webm, .mp4, .webp [default: .]
  --chrome-path <path>    Path to Chrome/Chromium executable (auto-detected)
  --webp-width <px>       Animated WebP width [default: 1280]
  --webp-fps <n>          Animated WebP frame rate (1-30) [default: 10]
  --webp-quality <0-100>  Animated WebP quality [default: 76]
  --skip-webp             Skip animated WebP encoding (produce .webm + .mp4 only)
  --bootstrap             Auto-install playwright-core + ffmpeg (+ chromium if needed)
  --upload                Upload .webp, .mp4, and this script to GitHub release
  --repo <owner/repo>     GitHub repo for --upload [default: ${DEFAULT_REPO}]
  --release-tag <tag>     GitHub release tag for --upload [default: ${DEFAULT_RELEASE_TAG}]
  -h, --help              Show this help message
`;
}

function normalizeHttpUrl(raw, flagName) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid URL for ${flagName}: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${flagName} must use http: or https:, got: ${raw}`);
  }
  const href = parsed.href;
  return href.endsWith('/') ? href : `${href}/`;
}

function parseNumberOption(raw, flagName, { min, max, integer = false }) {
  const num = Number(raw);
  if (!Number.isFinite(num) || (integer && !Number.isInteger(num)) || num < min || num > max) {
    throw new Error(`Invalid value for ${flagName}: "${raw}" (expected ${integer ? 'integer' : 'number'} between ${min} and ${max})`);
  }
  return num;
}

export function parseCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'primary-url': { type: 'string' },
      'coreclr-url': { type: 'string' },
      'secondary-url': { type: 'string' },
      'sqlite-url': { type: 'string' },
      'unit-id': { type: 'string', default: DEFAULT_UNIT_ID },
      'out-dir': { type: 'string', default: process.cwd() },
      'chrome-path': { type: 'string' },
      'webp-width': { type: 'string', default: '1280' },
      'webp-fps': { type: 'string', default: '10' },
      'webp-quality': { type: 'string', default: '76' },
      'skip-webp': { type: 'boolean', default: false },
      bootstrap: { type: 'boolean', default: false },
      upload: { type: 'boolean', default: false },
      repo: { type: 'string', default: DEFAULT_REPO },
      'release-tag': { type: 'string', default: DEFAULT_RELEASE_TAG },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  });

  if (values.help) {
    return { help: true };
  }

  const rawPrimary = values['primary-url'] ?? values['coreclr-url'] ?? DEFAULT_PRIMARY_URL;
  const rawSecondary = values['secondary-url'] ?? values['sqlite-url'] ?? DEFAULT_SECONDARY_URL;

  return {
    help: false,
    primaryUrl: normalizeHttpUrl(rawPrimary, '--primary-url'),
    secondaryUrl: normalizeHttpUrl(rawSecondary, '--secondary-url'),
    unitId: values['unit-id'],
    outDir: path.resolve(values['out-dir']),
    chromePath: values['chrome-path'] || null,
    webpWidth: parseNumberOption(values['webp-width'], '--webp-width', { min: 160, max: 3840, integer: true }),
    webpFps: parseNumberOption(values['webp-fps'], '--webp-fps', { min: 1, max: 30 }),
    webpQuality: parseNumberOption(values['webp-quality'], '--webp-quality', { min: 0, max: 100, integer: true }),
    skipWebp: Boolean(values['skip-webp']),
    bootstrap: Boolean(values.bootstrap),
    upload: Boolean(values.upload),
    repo: values.repo,
    releaseTag: values['release-tag'],
  };
}

function checkCommand(bin, installHint) {
  try {
    execFileSync('which', [bin], { stdio: 'pipe' });
  } catch {
    throw new Error(`Required binary '${bin}' not found on PATH. ${installHint}`);
  }
}

export function detectChromePath(explicitPath, env = process.env, existsSync = fs.existsSync) {
  if (explicitPath) {
    if (!existsSync(explicitPath)) {
      throw new Error(`--chrome-path does not exist: ${explicitPath}`);
    }
    return explicitPath;
  }
  const candidates = [
    env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function resolvePlaywright(bootstrap, hasSystemChrome) {
  const require = createRequire(import.meta.url);
  const cacheDir = path.join(os.homedir(), '.cache', 'aamf-demo-pw');
  const candidateRoots = [
    process.env.PLAYWRIGHT_DIR,
    process.cwd(),
    cacheDir,
    '/tmp/aamf-pw',
  ].filter(Boolean);

  const tryLoad = () => {
    for (const modName of ['playwright-core', 'playwright']) {
      try {
        return require(modName);
      } catch {
        // continue checking explicit roots
      }
      for (const root of candidateRoots) {
        const modPath = path.join(root, 'node_modules', modName);
        if (fs.existsSync(modPath)) {
          return require(modPath);
        }
      }
    }
    return null;
  };

  let pw = tryLoad();
  if (bootstrap) {
    fs.mkdirSync(cacheDir, { recursive: true });
    if (!pw) {
      if (!fs.existsSync(path.join(cacheDir, 'package.json'))) {
        execFileSync('npm', ['init', '-y'], { cwd: cacheDir, stdio: 'pipe' });
      }
      console.log(`Installing playwright-core into ${cacheDir}...`);
      execFileSync('npm', ['install', '--no-audit', '--no-fund', 'playwright-core'], {
        cwd: cacheDir,
        stdio: 'inherit',
      });
      pw = tryLoad();
    }
    const pwBin = [
      path.join(cacheDir, 'node_modules', '.bin', 'playwright-core'),
      path.join(process.cwd(), 'node_modules', '.bin', 'playwright-core'),
      path.join('/tmp/aamf-pw', 'node_modules', '.bin', 'playwright-core'),
    ].find((p) => fs.existsSync(p));
    if (pwBin) {
      const targets = hasSystemChrome ? ['ffmpeg'] : ['chromium', 'ffmpeg'];
      execFileSync(pwBin, ['install', ...targets], { cwd: path.dirname(path.dirname(path.dirname(pwBin))), stdio: 'inherit' });
    }
  }

  if (!pw) {
    throw new Error(
      'playwright-core was not found. Re-run with `--bootstrap` to install it into ~/.cache/aamf-demo-pw, ' +
        'or install playwright-core and set PLAYWRIGHT_DIR.',
    );
  }
  return pw;
}

export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function formatProjectTitle(projectName) {
  const known = {
    'coreclr-to-rust': { label: 'CoreCLR', migration: 'C++ → Rust' },
    'sqlite-to-rust': { label: 'SQLite', migration: 'C → Rust' },
  };
  if (known[projectName]) return known[projectName];
  return { label: projectName || 'Migration', migration: '' };
}

export function chooseFocusUnit(units, preferredUnitId) {
  const list = Array.isArray(units) ? units : [];
  const ids = list.map((u) => u.unitId || u.id).filter(Boolean);
  if (preferredUnitId && ids.includes(preferredUnitId)) {
    return preferredUnitId;
  }
  const fallback = [...list].sort(
    (a, b) =>
      ((b.dependsOn?.length || 0) > 0 ? 1 : 0) - ((a.dependsOn?.length || 0) > 0 ? 1 : 0) ||
      (b.totalTasks || 0) - (a.totalTasks || 0),
  )[0];
  return fallback?.unitId || fallback?.id || preferredUnitId;
}

const OVERLAY_CSS = `
  #aamf-demo-root {
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 2147483640;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
  }

  #aamf-demo-curtain {
    position: fixed;
    inset: 0;
    background:
      radial-gradient(ellipse 68% 58% at 50% 42%, rgba(56, 189, 248, 0.14), transparent 72%),
      radial-gradient(ellipse 46% 40% at 74% 72%, rgba(52, 211, 153, 0.09), transparent 70%),
      radial-gradient(circle at 1px 1px, rgba(148, 163, 184, 0.12) 1px, transparent 0) 0 0 / 28px 28px,
      #090e1a;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 56px 72px;
    opacity: 0;
    transition: opacity 240ms cubic-bezier(0.22, 1, 0.36, 1);
  }
  #aamf-demo-curtain.visible { opacity: 1; }
  #aamf-demo-curtain.instant { transition: none; }
  .aamf-curtain-inner {
    max-width: 1080px;
    width: 100%;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 18px;
  }
  .aamf-eyebrow {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 6px 14px;
    border-radius: 999px;
    background: rgba(56, 189, 248, 0.12);
    border: 1px solid rgba(56, 189, 248, 0.34);
    color: #7dd3fc;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.14em;
    text-transform: uppercase;
  }
  .aamf-eyebrow-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #38bdf8;
    box-shadow: 0 0 10px rgba(56, 189, 248, 0.9);
  }
  .aamf-hero-title {
    margin: 0;
    font-size: 76px;
    font-weight: 800;
    letter-spacing: -0.04em;
    line-height: 1.02;
    background: linear-gradient(135deg, #f8fafc 15%, #bae6fd 60%, #6ee7b7 100%);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
  }
  .aamf-hero-title.medium { font-size: 54px; }
  .aamf-hero-subtitle {
    margin: 0;
    max-width: 780px;
    font-size: 21px;
    font-weight: 400;
    line-height: 1.48;
    color: #cbd5e1;
  }
  .aamf-stat-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 14px;
    margin-top: 12px;
  }
  .aamf-stat-chip {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 10px 18px;
    border-radius: 12px;
    background: rgba(16, 24, 43, 0.88);
    border: 1px solid rgba(51, 65, 85, 0.9);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.4);
    color: #e2e8f0;
    font-size: 14px;
    font-weight: 500;
  }
  .aamf-stat-chip strong { color: #f8fafc; font-weight: 700; }
  .aamf-stat-badge {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 12px;
    padding: 2px 8px;
    border-radius: 6px;
    background: rgba(56, 189, 248, 0.14);
    color: #7dd3fc;
    border: 1px solid rgba(56, 189, 248, 0.25);
  }
  .aamf-stat-badge.ok {
    background: rgba(52, 211, 153, 0.14);
    color: #6ee7b7;
    border-color: rgba(52, 211, 153, 0.28);
  }

  .aamf-pillar-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 16px;
    width: 100%;
    margin-top: 14px;
    text-align: left;
  }
  .aamf-pillar {
    padding: 18px 20px;
    border-radius: 14px;
    background: rgba(16, 24, 43, 0.9);
    border: 1px solid rgba(51, 65, 85, 0.9);
    box-shadow: 0 16px 36px rgba(0, 0, 0, 0.45);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .aamf-pillar-num {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.1em;
    color: #38bdf8;
    text-transform: uppercase;
  }
  .aamf-pillar-title {
    font-size: 17px;
    font-weight: 700;
    color: #f8fafc;
    letter-spacing: -0.01em;
  }
  .aamf-pillar-desc {
    font-size: 13.5px;
    line-height: 1.45;
    color: #94a3b8;
  }
  .aamf-footer-line {
    margin-top: 12px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 12.5px;
    color: #64748b;
    letter-spacing: 0.04em;
  }

  #aamf-demo-card {
    position: fixed;
    bottom: 24px;
    left: 24px;
    width: 472px;
    padding: 18px 20px 17px 22px;
    border-radius: 14px;
    background: rgba(11, 18, 34, 0.92);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    border: 1px solid rgba(56, 189, 248, 0.34);
    box-shadow:
      0 20px 52px rgba(0, 0, 0, 0.65),
      0 0 0 1px rgba(255, 255, 255, 0.05) inset;
    opacity: 0;
    transform: translateY(10px);
    transition:
      opacity 220ms cubic-bezier(0.22, 1, 0.36, 1),
      transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
    overflow: hidden;
  }
  #aamf-demo-card::before {
    content: "";
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 4px;
    background: linear-gradient(180deg, #38bdf8 0%, #34d399 100%);
  }
  #aamf-demo-card.pos-bottom-right {
    left: auto;
    right: 20px;
    width: 380px;
  }
  #aamf-demo-card.visible {
    opacity: 1;
    transform: translateY(0);
  }
  .aamf-card-kicker {
    display: flex;
    align-items: center;
    gap: 8px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.11em;
    color: #38bdf8;
    text-transform: uppercase;
    margin-bottom: 6px;
  }
  .aamf-card-title {
    margin: 0 0 7px 0;
    font-size: 18.5px;
    font-weight: 750;
    letter-spacing: -0.02em;
    line-height: 1.24;
    color: #f8fafc;
  }
  .aamf-card-body {
    margin: 0;
    font-size: 13.5px;
    line-height: 1.48;
    color: #cbd5e1;
  }
  .aamf-card-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 12px;
  }
  .aamf-tag {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    font-weight: 600;
    padding: 3px 8px;
    border-radius: 6px;
    background: rgba(30, 41, 59, 0.9);
    border: 1px solid rgba(71, 85, 105, 0.7);
    color: #93c5fd;
  }

  .aamf-ripple {
    position: fixed;
    width: 18px;
    height: 18px;
    margin-left: -9px;
    margin-top: -9px;
    border-radius: 50%;
    border: 2.5px solid #38bdf8;
    background: rgba(56, 189, 248, 0.22);
    box-shadow: 0 0 18px rgba(56, 189, 248, 0.75);
    pointer-events: none;
    z-index: 2147483645;
    animation: aamfRipple 420ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
  }
  @keyframes aamfRipple {
    0% { transform: scale(0.6); opacity: 0.95; }
    100% { transform: scale(3.4); opacity: 0; }
  }

  #aamf-progress-track {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    height: 3px;
    background: rgba(30, 41, 59, 0.7);
    z-index: 2147483646;
  }
  #aamf-progress-fill {
    height: 100%;
    width: 0%;
    background: linear-gradient(90deg, #38bdf8 0%, #34d399 100%);
    box-shadow: 0 0 10px rgba(56, 189, 248, 0.7);
    transition: width 120ms linear;
  }
`;

function buildOverlayBootstrap() {
  return ({ css, initialCurtainHtml: curtainHtml, progressStartEpoch: startEpoch, totalMs: durMs }) => {
    const mount = () => {
      if (document.getElementById('aamf-demo-root')) return;
      const style = document.createElement('style');
      style.id = 'aamf-demo-style';
      style.textContent = css;
      (document.head || document.documentElement).appendChild(style);

      const root = document.createElement('div');
      root.id = 'aamf-demo-root';
      root.innerHTML = `
        <div id="aamf-demo-curtain"></div>
        <div id="aamf-demo-card"></div>
        <div id="aamf-progress-track"><div id="aamf-progress-fill"></div></div>
      `;
      (document.body || document.documentElement).appendChild(root);

      if (curtainHtml) {
        const curtain = document.getElementById('aamf-demo-curtain');
        curtain.classList.add('instant', 'visible');
        curtain.innerHTML = curtainHtml;
        requestAnimationFrame(() => curtain.classList.remove('instant'));
      }

      if (startEpoch) {
        window.__aamfStartEpoch = startEpoch;
        window.__aamfTotalMs = durMs;
        const tick = () => {
          const fill = document.getElementById('aamf-progress-fill');
          if (!fill || !window.__aamfStartEpoch) return;
          const pct = Math.max(0, Math.min(100, ((Date.now() - window.__aamfStartEpoch) / window.__aamfTotalMs) * 100));
          fill.style.width = `${pct.toFixed(2)}%`;
          if (pct < 100) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }
    };
    if (document.body) {
      mount();
    } else {
      document.addEventListener('DOMContentLoaded', mount, { once: true });
      mount();
    }
  };
}

export function buildIntroHtml(primarySnap, secondarySnap) {
  const p = formatProjectTitle(primarySnap.projectName);
  const s = formatProjectTitle(secondarySnap.projectName);
  return `
    <div class="aamf-curtain-inner">
      <div class="aamf-eyebrow"><span class="aamf-eyebrow-dot"></span>Autonomous Agent Migration Framework</div>
      <h1 class="aamf-hero-title">AAMF</h1>
      <p class="aamf-hero-subtitle">Decompose legacy codebases, freeze a dependency DAG, isolate parallel agents, and verify parity.</p>
      <div class="aamf-stat-row">
        <div class="aamf-stat-chip"><strong>${escapeHtml(p.label)}</strong> ${escapeHtml(p.migration)} <span class="aamf-stat-badge">${primarySnap.unitsTotal} Units · ${primarySnap.tasksTotal} Tasks</span></div>
        <div class="aamf-stat-chip"><strong>${escapeHtml(s.label)}</strong> ${escapeHtml(s.migration)} <span class="aamf-stat-badge ok">${secondarySnap.unitsTotal} Units · ${secondarySnap.tasksTotal} Tasks</span></div>
      </div>
    </div>
  `;
}

export function buildTransitionHtml(secondarySnap) {
  const s = formatProjectTitle(secondarySnap.projectName);
  const titleText = s.migration ? `${s.label} · ${s.migration}` : s.label;
  return `
    <div class="aamf-curtain-inner">
      <div class="aamf-eyebrow"><span class="aamf-eyebrow-dot"></span>Stage 4 Convergence</div>
      <h2 class="aamf-hero-title medium">${escapeHtml(titleText)}</h2>
      <p class="aamf-hero-subtitle">${secondarySnap.tasksCompleted} / ${secondarySnap.tasksTotal} tasks complete across ${secondarySnap.unitsTotal} units — now verifying whole-repo parity.</p>
    </div>
  `;
}

const OUTRO_HTML = `
  <div class="aamf-curtain-inner">
    <div class="aamf-eyebrow"><span class="aamf-eyebrow-dot"></span>Autonomous Agent Migration Framework</div>
    <h2 class="aamf-hero-title medium">AAMF</h2>
    <div class="aamf-pillar-grid">
      <div class="aamf-pillar">
        <span class="aamf-pillar-num">01 · Decompose</span>
        <span class="aamf-pillar-title">Structural Boundaries</span>
        <span class="aamf-pillar-desc">SCIP symbol &amp; call graphs feed a deterministic boundary review and shared contract charter.</span>
      </div>
      <div class="aamf-pillar">
        <span class="aamf-pillar-num">02 · Freeze DAG</span>
        <span class="aamf-pillar-title">Executable Graph</span>
        <span class="aamf-pillar-desc">Scaffold target crates and freeze unit &amp; task dependencies for critical-path scheduling.</span>
      </div>
      <div class="aamf-pillar">
        <span class="aamf-pillar-num">03 · Isolate &amp; Iterate</span>
        <span class="aamf-pillar-title">Scoped Concurrency</span>
        <span class="aamf-pillar-desc">Versioned unit branches, OS sandboxes, and wide-unit leaf fans keep parallel agents safe.</span>
      </div>
      <div class="aamf-pillar">
        <span class="aamf-pillar-num">04 · Verify &amp; Converge</span>
        <span class="aamf-pillar-title">Parity Assurance</span>
        <span class="aamf-pillar-desc">Build, lint, test, causal audits, and differential oracles close every behavioral gap.</span>
      </div>
    </div>
    <div class="aamf-footer-line">Deterministic runtime · Auditable Git &amp; SQLite ledger · Resumable safe points</div>
  </div>
`;

async function fetchJson(url, roleLabel) {
  let res;
  try {
    res = await fetch(url);
  } catch (err) {
    throw new Error(
      `Could not reach ${roleLabel} visualizer at ${url} (${err instanceof Error ? err.message : String(err)}). ` +
        'Start it first with: npx aamf visualize -c <migration.config.json> --port <port>',
    );
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${roleLabel} visualizer endpoint ${url}`);
  }
  return res.json();
}

async function prewarmAndReadStates(primaryUrl, secondaryUrl, unitId) {
  const [primaryState, secondaryState] = await Promise.all([
    fetchJson(`${primaryUrl}api/state`, 'primary'),
    fetchJson(`${secondaryUrl}api/state`, 'secondary'),
  ]);

  const primarySnap = primaryState.snapshot;
  const secondarySnap = secondaryState.snapshot;
  const chosenUnit = chooseFocusUnit(primarySnap.units, unitId);

  await Promise.all([
    fetch(`${primaryUrl}api/inspect/stage/1`).then((r) => r.text()),
    fetch(`${primaryUrl}api/inspect/unit/${encodeURIComponent(chosenUnit)}`).then((r) => r.text()),
    fetch(`${primaryUrl}api/timeline`).then((r) => r.text()),
  ]);

  return { primarySnap, secondarySnap, chosenUnit };
}

async function rippleAtLocator(page, locator) {
  const box = await locator.boundingBox();
  if (!box) return;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.evaluate(({ x, y }) => {
    const el = document.createElement('div');
    el.className = 'aamf-ripple';
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 500);
  }, { x: cx, y: cy });
}

async function showCurtain(page, html, { instant = false } = {}) {
  await page.evaluate(({ html: h, instant: inst }) => {
    const el = document.getElementById('aamf-demo-curtain');
    if (!el) return;
    el.innerHTML = h;
    if (inst) {
      el.classList.add('instant', 'visible');
      void el.offsetHeight;
      el.classList.remove('instant');
    } else {
      el.classList.remove('instant');
      el.classList.add('visible');
    }
  }, { html, instant });
}

async function hideCurtain(page) {
  await page.evaluate(() => {
    const el = document.getElementById('aamf-demo-curtain');
    if (el) el.classList.remove('visible');
  });
}

async function showCard(page, { kicker, title, body, tags = [], position = 'bottom-left' }) {
  await page.evaluate(({ kicker: k, title: t, body: b, tags: tg, position: pos }) => {
    const el = document.getElementById('aamf-demo-card');
    if (!el) return;
    el.classList.remove('visible');
    el.classList.toggle('pos-bottom-right', pos === 'bottom-right');
    el.innerHTML = `
      <div class="aamf-card-kicker">${k}</div>
      <h3 class="aamf-card-title">${t}</h3>
      <p class="aamf-card-body">${b}</p>
      ${tg.length ? `<div class="aamf-card-tags">${tg.map((x) => `<span class="aamf-tag">${x}</span>`).join('')}</div>` : ''}
    `;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => el.classList.add('visible'));
    });
  }, { kicker, title, body, tags, position });
}

async function hideCard(page) {
  await page.evaluate(() => {
    const el = document.getElementById('aamf-demo-card');
    if (el) el.classList.remove('visible');
  });
}

async function startProgress(page, startEpoch) {
  await page.evaluate(({ start, total }) => {
    window.__aamfStartEpoch = start;
    window.__aamfTotalMs = total;
    const tick = () => {
      const fill = document.getElementById('aamf-progress-fill');
      if (!fill || !window.__aamfStartEpoch) return;
      const pct = Math.max(0, Math.min(100, ((Date.now() - window.__aamfStartEpoch) / window.__aamfTotalMs) * 100));
      fill.style.width = `${pct.toFixed(2)}%`;
      if (pct < 100) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, { start: startEpoch, total: TOTAL_ESTIMATED_MS });
}

function transcodeMp4(webmPath, mp4Path) {
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-i', webmPath,
      '-c:v', 'libx264',
      '-preset', 'slow',
      '-crf', '18',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      '-an',
      mp4Path,
    ],
    { stdio: 'pipe' },
  );
}

function encodeAnimatedWebp(mp4Path, webpPath, { width, fps, quality }) {
  const framesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aamf-demo-webp-'));
  try {
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-v', 'error',
        '-i', mp4Path,
        '-vf', `fps=${fps},scale=${width}:-2:flags=lanczos`,
        path.join(framesDir, 'f_%04d.png'),
      ],
      { stdio: 'pipe' },
    );

    const frameFiles = fs
      .readdirSync(framesDir)
      .filter((f) => f.endsWith('.png'))
      .sort()
      .map((f) => path.join(framesDir, f));

    if (frameFiles.length === 0) {
      throw new Error('No frames extracted from MP4 for WebP encoding');
    }

    const frameDelayMs = Math.round(1000 / fps);
    execFileSync(
      'img2webp',
      [
        '-loop', '0',
        '-d', String(frameDelayMs),
        '-lossy',
        '-q', String(quality),
        '-m', '4',
        '-min_size',
        ...frameFiles,
        '-o', webpPath,
      ],
      { stdio: 'pipe' },
    );
  } finally {
    fs.rmSync(framesDir, { recursive: true, force: true });
  }
}

function ensureReleaseAndUpload({ repo, releaseTag, assets }) {
  let exists = true;
  try {
    execFileSync('gh', ['release', 'view', releaseTag, '--repo', repo], { stdio: 'pipe' });
  } catch {
    exists = false;
  }

  if (!exists) {
    execFileSync(
      'gh',
      [
        'release', 'create', releaseTag,
        ...assets,
        '--repo', repo,
        '--target', 'main',
        '--prerelease',
        '--latest=false',
        '--title', 'Demo Assets',
        '--notes', 'Externally hosted media assets for the AAMF README. Regenerate with `npm run demo:generate -- --bootstrap --upload`.',
      ],
      { stdio: 'inherit' },
    );
    return;
  }

  execFileSync(
    'gh',
    ['release', 'upload', releaseTag, ...assets, '--repo', repo, '--clobber'],
    { stdio: 'inherit' },
  );
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseCli(argv);
  if (opts.help) {
    process.stdout.write(formatHelp());
    return null;
  }

  fs.mkdirSync(opts.outDir, { recursive: true });

  checkCommand('ffmpeg', 'Install via: brew install ffmpeg');
  if (!opts.skipWebp) {
    checkCommand('img2webp', 'Install via: brew install webp (or pass --skip-webp)');
  }
  if (opts.upload) {
    checkCommand('gh', 'Install GitHub CLI via: brew install gh');
  }

  const chromePath = detectChromePath(opts.chromePath);
  const { chromium } = resolvePlaywright(opts.bootstrap, Boolean(chromePath));

  const { primarySnap, secondarySnap, chosenUnit } = await prewarmAndReadStates(
    opts.primaryUrl,
    opts.secondaryUrl,
    opts.unitId,
  );

  const webmPath = path.join(opts.outDir, 'aamf-migration-demo.webm');
  const mp4Path = path.join(opts.outDir, 'aamf-migration-demo.mp4');
  const webpPath = path.join(opts.outDir, 'aamf-migration-demo.webp');

  const introHtml = buildIntroHtml(primarySnap, secondarySnap);
  const transitionHtml = buildTransitionHtml(secondarySnap);
  const secondaryTitle = formatProjectTitle(secondarySnap.projectName);
  const outcomes = [];

  const launchOpts = {
    headless: true,
    args: ['--font-render-hinting=none'],
  };
  if (chromePath) launchOpts.executablePath = chromePath;

  const browser = await chromium.launch(launchOpts);
  const context = await browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();

  // Pre-load Stage 1 on the primary visualizer before starting screencast
  await page.goto(opts.primaryUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: primarySnap.projectName }).waitFor();
  await page.getByRole('button', { name: /1 Architect & Propose/ }).click();
  await page.locator('main').filter({ hasText: 'architecture-proposal.json' }).waitFor({ timeout: 10000 });
  await page.waitForTimeout(200);
  outcomes.push(`Loaded Stage 1 artifacts on ${primarySnap.projectName}`);

  await page.evaluate(buildOverlayBootstrap(), {
    css: OVERLAY_CSS,
    initialCurtainHtml: introHtml,
    progressStartEpoch: null,
    totalMs: TOTAL_ESTIMATED_MS,
  });
  await page.waitForTimeout(200);

  const recStart = Date.now();
  await page.screencast.start({
    path: webmPath,
    size: VIEWPORT,
  });

  try {
    await startProgress(page, recStart);

    // ─── BRIEF INTRO CARD ─────────────────────────────────────────────────
    await page.waitForTimeout(1400);

    // ─── CHAPTER 01: STRUCTURAL DECOMPOSITION ─────────────────────────────
    await hideCurtain(page);
    await page.waitForTimeout(160);
    await showCard(page, {
      kicker: '01 / 05 · Structural Decomposition',
      title: 'SCIP graph → clean compilation units',
      body: 'Stage 0 indexes symbols, calls, and types. Stage 1 runs a deterministic boundary review and produces a modular unit proposal plus contract charter.',
      tags: ['SCIP Indexing', 'Boundary Review', 'Contract Charter'],
      position: 'bottom-right',
    });
    await page.waitForTimeout(3500);

    // ─── CHAPTER 02: ASSEMBLING THE DAG ───────────────────────────────────
    await hideCard(page);
    await page.waitForTimeout(140);
    const stage3Btn = page.getByRole('button', { name: /3 Unit Build & Certify/ });
    await rippleAtLocator(page, stage3Btn);
    await stage3Btn.click();
    await page.waitForTimeout(160);

    const clearS1Insp = page.locator('aside button').filter({ hasText: /^✕$|^×$/ }).first();
    if (await clearS1Insp.isVisible().catch(() => false)) {
      await clearS1Insp.click();
      await page.waitForTimeout(100);
    }

    const fitBtn = page.getByRole('button', { name: 'Fit', exact: true });
    await fitBtn.click();
    await page.waitForTimeout(200);

    const unitNodeCount = await page.locator('.dag-node').count();
    outcomes.push(`Rendered ${unitNodeCount} compilation units in Stage 3 macro DAG`);

    await showCard(page, {
      kicker: '02 / 05 · Assembling the DAG',
      title: 'Freeze an executable unit & task DAG',
      body: 'Stage 2 scaffolds crates and freezes dependencies. Selecting a unit highlights upstream contracts (cyan) and downstream dependents (amber).',
      tags: [`${primarySnap.unitsTotal} Units · ${primarySnap.tasksTotal} Tasks`, 'Critical-Path Order', 'Live Contracts'],
      position: 'bottom-left',
    });
    await page.waitForTimeout(1700);

    const targetUnitNode = page.locator(`.dag-node[data-unit-id="${chosenUnit}"]`);
    await rippleAtLocator(page, targetUnitNode);
    await targetUnitNode.click();
    await page.locator('aside').filter({ hasText: 'Open Unit Tasks' }).waitFor({ timeout: 10000 });
    await page.waitForTimeout(120);
    outcomes.push(`Highlighted dependencies and opened Inspector for unit ${chosenUnit}`);
    await page.waitForTimeout(3300);

    // ─── CHAPTER 03: TASK & UNIT ISOLATION ────────────────────────────────
    await hideCard(page);
    await page.waitForTimeout(140);
    await rippleAtLocator(page, targetUnitNode);
    await targetUnitNode.dblclick();
    const allUnitsBtn = page.getByRole('button', { name: new RegExp(`^All Units \\(${primarySnap.unitsTotal}\\)$`) });
    await allUnitsBtn.waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForTimeout(220);

    const scopedNodes = await page.locator('.dag-node').count();
    outcomes.push(`Drilled into unit-scoped task DAG for ${chosenUnit} (${scopedNodes} nodes)`);

    await showCard(page, {
      kicker: '03 / 05 · Task & Unit Isolation',
      title: 'Unit branches, OS sandboxes & wide-unit fans',
      body: 'Each unit builds on a versioned Git branch inside an OS sandbox. Wide units run a JIT spine, fan out parallel leaf sub-branches, then merge atomically.',
      tags: ['Unit Git Branches', 'OS Sandbox', 'Wide-Unit Concurrency'],
      position: 'bottom-left',
    });
    await page.waitForTimeout(4000);

    const traceTab = page.getByRole('button', { name: 'Trace', exact: true });
    if (await traceTab.isVisible().catch(() => false)) {
      await rippleAtLocator(page, traceTab);
      await traceTab.click();
      await page.waitForTimeout(1600);
    } else {
      await page.waitForTimeout(1600);
    }

    // ─── CHAPTER 04: ITERATIVE MIGRATION ──────────────────────────────────
    await hideCard(page);
    await page.waitForTimeout(140);
    await rippleAtLocator(page, allUnitsBtn);
    await allUnitsBtn.click();
    await page.waitForTimeout(180);

    const closeInspBtn = page.locator('aside button').filter({ hasText: /^✕$|^×$/ }).first();
    if (await closeInspBtn.isVisible().catch(() => false)) {
      await closeInspBtn.click();
      await page.waitForTimeout(100);
    }

    const focusActiveBtn = page.getByRole('button', { name: 'Focus Active', exact: true });
    await rippleAtLocator(page, focusActiveBtn);
    await focusActiveBtn.click();
    await page.waitForTimeout(200);

    await showCard(page, {
      kicker: '04 / 05 · Iterative Migration',
      title: 'Parallel Ready-DAG execution & live telemetry',
      body: 'Concurrent implementers, causal auditors, and resolvers advance across unlocked units with safe-point resume.',
      tags: ['Ready-DAG Engine', 'Causal Audits', 'Safe-Point Resume'],
      position: 'bottom-left',
    });
    await page.waitForTimeout(2700);

    await hideCard(page);
    await page.waitForTimeout(120);
    const timelineBtn = page.getByRole('button', { name: 'Timeline', exact: true });
    await rippleAtLocator(page, timelineBtn);
    await timelineBtn.click();
    const sortSel = page.locator('#tl-sort-select');
    await sortSel.waitFor({ state: 'visible', timeout: 10000 });
    await sortSel.selectOption('duration');
    await page.waitForTimeout(140);
    outcomes.push('Rendered Timeline view sorted by longest unit duration');

    await showCard(page, {
      kicker: '04 / 05 · Iterative Migration',
      title: 'Full cost, role & session visibility',
      body: 'A live SQLite ledger tracks per-role spend, session pause/resume gaps, and compilation-unit Gantt spans.',
      tags: ['By-Role Spend', 'Session Resume', 'Activity Gantt'],
      position: 'bottom-right',
    });
    await page.waitForTimeout(3200);

    // ─── SEAMLESS TRANSITION TO SECONDARY PROJECT ─────────────────────────
    await hideCard(page);
    await page.waitForTimeout(120);
    await showCurtain(page, transitionHtml);
    await page.waitForTimeout(280);

    await page.addInitScript(buildOverlayBootstrap(), {
      css: OVERLAY_CSS,
      initialCurtainHtml: transitionHtml,
      progressStartEpoch: recStart,
      totalMs: TOTAL_ESTIMATED_MS,
    });

    await page.goto(opts.secondaryUrl, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: secondarySnap.projectName }).waitFor();
    await page.waitForTimeout(180);

    const viewS3Btn = page.getByRole('button', { name: /View Stage 3 Graph/ });
    if (await viewS3Btn.isVisible().catch(() => false)) {
      await viewS3Btn.click();
      await page.waitForTimeout(180);
      await page.getByRole('button', { name: 'Fit', exact: true }).click();
      await page.waitForTimeout(140);
    }
    await page.waitForTimeout(260);

    // ─── CHAPTER 05: VERIFICATION & CONVERGENCE ───────────────────────────
    await hideCurtain(page);
    await page.waitForTimeout(160);

    const secondaryUnits = await page.locator('.dag-node').count();
    outcomes.push(`Rendered ${secondarySnap.projectName} Stage 3 DAG (${secondaryUnits} units)`);

    await showCard(page, {
      kicker: '05 / 05 · Verification & Convergence',
      title: `All ${secondarySnap.unitsTotal} ${secondaryTitle.label} crates built — verify parity`,
      body: `With all ${secondarySnap.tasksTotal} tasks complete, AAMF advances to Stage 4 whole-repository verification.`,
      tags: [
        `${secondarySnap.tasksCompleted} / ${secondarySnap.tasksTotal} Tasks`,
        `${secondarySnap.unitsTotal} Units`,
        'Stage 4 Ready',
      ],
      position: 'bottom-left',
    });
    await page.waitForTimeout(1900);

    await hideCard(page);
    await page.waitForTimeout(120);
    const stage4Btn = page.getByRole('button', { name: /4 Finalize & Certify/ });
    await rippleAtLocator(page, stage4Btn);
    await stage4Btn.click();
    await page.locator('main').filter({ hasText: 'verified-build' }).waitFor({ timeout: 10000 });
    await page.waitForTimeout(140);
    outcomes.push(`Verified Stage 4 gates and convergence timeline on ${secondarySnap.projectName}`);

    await showCard(page, {
      kicker: '05 / 05 · Verification & Convergence',
      title: 'Executable gates & differential oracles',
      body: 'Build, lint, test, and live differential oracles (Tcl suite + sqllogictest) converge iteratively toward legacy parity.',
      tags: ['Build · Lint · Test', 'Differential Oracle', 'Convergence Loop'],
      position: 'bottom-right',
    });
    await page.waitForTimeout(2300);

    await page.evaluate(() => {
      const candidates = [
        document.querySelector('#stage4-view'),
        document.querySelector('.stage4-workspace'),
        document.querySelector('main > *'),
        document.querySelector('main'),
      ].filter(Boolean);
      for (const el of candidates) {
        if (el.scrollHeight > el.clientHeight + 20) {
          el.scrollTo({ top: Math.min(260, el.scrollHeight - el.clientHeight), behavior: 'smooth' });
          break;
        }
      }
    });
    await page.waitForTimeout(2000);

    // ─── OUTRO CARD ───────────────────────────────────────────────────────
    await hideCard(page);
    await page.waitForTimeout(140);
    await showCurtain(page, OUTRO_HTML);
    await page.waitForTimeout(2200);
  } finally {
    await page.screencast.stop();
  }

  const elapsedSec = Number(((Date.now() - recStart) / 1000).toFixed(1));
  await page.close();
  await context.close();
  await browser.close();

  transcodeMp4(webmPath, mp4Path);
  const result = {
    status: 'ok',
    elapsedSec,
    webm: { path: webmPath, bytes: fs.statSync(webmPath).size },
    mp4: { path: mp4Path, bytes: fs.statSync(mp4Path).size },
    webp: null,
    uploaded: false,
    outcomes,
  };

  if (!opts.skipWebp) {
    encodeAnimatedWebp(mp4Path, webpPath, {
      width: opts.webpWidth,
      fps: opts.webpFps,
      quality: opts.webpQuality,
    });
    const webpBytes = fs.statSync(webpPath).size;
    result.webp = { path: webpPath, bytes: webpBytes };
    if (webpBytes > 5 * 1024 * 1024) {
      console.warn(
        `Warning: ${webpPath} is ${(webpBytes / (1024 * 1024)).toFixed(2)} MB (>5 MB). ` +
          'Lower --webp-quality or --webp-fps if hosting through a 5 MB image proxy.',
      );
    }
  }

  if (opts.upload) {
    const assets = [mp4Path, fileURLToPath(import.meta.url)];
    if (!opts.skipWebp && fs.existsSync(webpPath)) assets.unshift(webpPath);
    ensureReleaseAndUpload({
      repo: opts.repo,
      releaseTag: opts.releaseTag,
      assets,
    });
    result.uploaded = true;
  }

  console.log(JSON.stringify(result, null, 2));
  return result;
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().then(
    () => process.exit(0),
    (err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}
