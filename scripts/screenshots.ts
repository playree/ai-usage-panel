/**
 * Regenerates the images of the README and the Marketplace in images/:
 *
 * - icon.png: the extension icon, drawn from icon.svg (256 × 256).
 * - screenshot.png and screenshot.ja.png: the panel and the status bar with sample values, for README.md and
 *   README.ja.md.
 *
 *   pnpm screenshots
 *
 * The panel is the real webview (dist/panel.js and dist/panel.css) with the values made by the same functions as the
 * extension (buildPanelModel and statusBarText), in a page that stands in for VS Code (the colors of the "Dark Modern"
 * theme and a stub of acquireVsCodeApi). The clock of the page is fixed, so the images do not depend on when they are
 * made. Nothing is read from the CLIs.
 *
 * Chrome is looked up in $CHROME_PATH, then in the Playwright browser cache (`pnpm exec playwright-core install chromium`;
 * another revision than the one playwright-core expects is found on Linux only), then among the browsers installed on the
 * system. The Japanese screenshot needs a Japanese font (Noto Sans CJK JP,
 * `fonts-noto-cjk` on Debian / Ubuntu); without one, its text is drawn as boxes.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser } from 'playwright-core';
import type { ProviderState, UsageWindow } from '../src/model';
import type { UsageView } from '../src/services/usageManager';
import { fillPlaceholders, type Translate } from '../src/time';
import type { HostMessage } from '../src/view/protocol';
import { statusBarText } from '../src/view/statusBar';
import { buildPanelModel } from '../src/view/viewModel';

/** The repository root: the script runs as dist/screenshots.cjs. */
const ROOT = resolve(__dirname, '..');
const IMAGES = join(ROOT, 'images');
const DIST = join(ROOT, 'dist');

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** The time the screenshots show: Tuesday, 2026-12-15 01:30 UTC. */
const NOW_MS = Date.UTC(2026, 11, 15, 1, 30);

type Language = { name: 'en' | 'ja'; file: string; locale: string; timezoneId: string; t: Translate };

const english: Translate = (message, ...args) => fillPlaceholders(message, args);

function bundleTranslator(path: string): Translate {
  const bundle = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
  return (message, ...args) => fillPlaceholders(bundle[message] ?? message, args);
}

const LANGUAGES: Language[] = [
  { name: 'en', file: 'screenshot.png', locale: 'en-US', timezoneId: 'America/New_York', t: english },
  {
    name: 'ja',
    file: 'screenshot.ja.png',
    locale: 'ja',
    timezoneId: 'Asia/Tokyo',
    t: bundleTranslator(join(ROOT, 'l10n', 'bundle.l10n.ja.json')),
  },
];

/** The colors of VS Code's "Dark Modern" theme for the variables panel.css uses, and of the frame around it. */
const THEME: Record<string, string> = {
  // The Japanese font is used only for the characters the fonts before it do not have.
  'font-family': "'Segoe UI', -apple-system, 'Noto Sans', 'Liberation Sans', 'Noto Sans CJK JP', sans-serif",
  'font-size': '13px',
  'editor-font-family': "Consolas, 'Courier New', 'DejaVu Sans Mono', monospace",
  foreground: '#cccccc',
  descriptionForeground: '#9d9d9d',
  focusBorder: '#0078d4',
  'panel-border': '#2b2b2b',
  'widget-border': '#313131',
  'button-background': '#0078d4',
  'button-foreground': '#ffffff',
  'button-hoverBackground': '#026ec1',
  'button-border': '#ffffff12',
  'charts-green': '#89d185',
  'charts-yellow': '#cca700',
  'charts-red': '#f14c4c',
  'editorError-foreground': '#f14c4c',
  'editorWarning-foreground': '#cca700',
  'textLink-foreground': '#4daafc',
  'textLink-activeForeground': '#4daafc',
  'textBlockQuote-background': '#2b2b2b',
  'textCodeBlock-background': '#2b2b2b',
};
const SIDEBAR_BACKGROUND = '#181818';
const EDITOR_BACKGROUND = '#1f1f1f';
const BORDER = '#2b2b2b';

function themeVariables(): string {
  return Object.entries(THEME)
    .map(([name, value]) => `--vscode-${name}: ${value};`)
    .join(' ');
}

function usageWindow(kind: 'fiveHour' | 'weekly', provider: string, usedPercent: number, resetsInMs: number): UsageWindow {
  return {
    id: `${provider}:${kind}`,
    kind,
    bucket: null,
    durationMinutes: kind === 'fiveHour' ? 300 : 10_080,
    usedPercent,
    resetsAtMs: NOW_MS + resetsInMs,
  };
}

function state(provider: 'claude' | 'codex', windows: UsageWindow[]): ProviderState {
  const observedAtMs = NOW_MS - 2 * MINUTE_MS;
  return {
    status: 'ok',
    snapshot: { schemaVersion: 1, provider, windows, observedAtMs, sourceUpdatedAtMs: null },
    lastAttemptAtMs: observedAtMs,
  };
}

/** The sample values: the same as the example of the status bar in the README. Antigravity is off, as by default. */
const VIEW: UsageView = {
  states: {
    claude: state('claude', [
      usageWindow('fiveHour', 'claude', 22, 2 * HOUR_MS + 15 * MINUTE_MS),
      usageWindow('weekly', 'claude', 58, 3 * DAY_MS + 4 * HOUR_MS),
    ]),
    codex: state('codex', [
      usageWindow('fiveHour', 'codex', 36, 3 * HOUR_MS + 40 * MINUTE_MS),
      usageWindow('weekly', 'codex', 15, 5 * DAY_MS + 2 * HOUR_MS),
    ]),
    antigravity: { status: 'unknown', snapshot: null, lastAttemptAtMs: null },
  },
  refreshing: { claude: false, codex: false, antigravity: false },
  enabled: { claude: true, codex: true, antigravity: false },
  automatic: false,
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** The webview of the panel, as the extension writes it, without the Content Security Policy. */
function panelHtml(language: Language): string {
  return `<!DOCTYPE html>
<html lang="${language.locale}">
<head>
<meta charset="UTF-8">
<link rel="stylesheet" href="${pathToFileURL(join(DIST, 'panel.css')).href}">
<style>html { ${themeVariables()} background: ${SIDEBAR_BACKGROUND}; } body { margin: 0; }</style>
<script>
window.panelMessages = [];
window.acquireVsCodeApi = () => ({ postMessage: (message) => window.panelMessages.push(message) });
</script>
</head>
<body class="vscode-dark">
<main id="root"></main>
<script src="${pathToFileURL(join(DIST, 'panel.js')).href}"></script>
</body>
</html>`;
}

/** The part of VS Code around the panel: the Activity Bar, the Side Bar with its title, an editor and the status bar. */
function frameHtml(language: Language, panelUrl: string): string {
  const activityIcon = readFileSync(join(ROOT, 'media', 'activitybar.svg'), 'utf8');
  const nls = JSON.parse(
    readFileSync(join(ROOT, language.name === 'ja' ? 'package.nls.ja.json' : 'package.nls.json'), 'utf8'),
  ) as Record<string, string>;
  const title = `${nls['viewsContainer.title']}: ${nls['view.panel.name']}`.toUpperCase();
  const status = statusBarText(VIEW, NOW_MS);
  return `<!DOCTYPE html>
<html lang="${language.locale}">
<head>
<meta charset="UTF-8">
<style>
html { ${themeVariables()} }
body { margin: 0; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: 13px; }
.window { display: flex; flex-direction: column; width: 760px; background: ${EDITOR_BACKGROUND}; }
.main { display: flex; }
.activitybar { width: 48px; background: ${SIDEBAR_BACKGROUND}; border-right: 1px solid ${BORDER}; }
.activitybar .item { height: 48px; display: flex; align-items: center; justify-content: center; color: #d7d7d7; border-left: 2px solid #0078d4; }
.activitybar svg { width: 24px; height: 24px; }
.sidebar { width: 400px; background: ${SIDEBAR_BACKGROUND}; border-right: 1px solid ${BORDER}; }
.sidebar-title { height: 35px; line-height: 35px; padding-left: 20px; font-size: 11px; color: var(--vscode-foreground); }
iframe { display: block; width: 100%; border: 0; }
.editor { flex: 1; }
.statusbar { height: 22px; display: flex; justify-content: flex-end; align-items: center; padding: 0 8px; background: ${SIDEBAR_BACKGROUND}; border-top: 1px solid ${BORDER}; font-size: 12px; }
.statusbar .item { padding: 0 5px; line-height: 22px; background: rgba(255, 255, 255, 0.12); border-radius: 3px; }
</style>
</head>
<body>
<div class="window">
  <div class="main">
    <div class="activitybar"><div class="item">${activityIcon}</div></div>
    <div class="sidebar">
      <div class="sidebar-title">${escapeHtml(title)}</div>
      <iframe src="${panelUrl}"></iframe>
    </div>
    <div class="editor"></div>
  </div>
  <div class="statusbar"><span class="item">${escapeHtml(status)}</span></div>
</div>
</body>
</html>`;
}

/** The newest Chromium of the Playwright cache, when the one playwright-core expects is not there. */
function cachedChromium(): string | undefined {
  const expected = chromium.executablePath();
  if (existsSync(expected)) return expected;
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), '.cache', 'ms-playwright');
  if (!existsSync(cache)) return undefined;
  const revisions = readdirSync(cache)
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((a, b) => Number(b.slice('chromium-'.length)) - Number(a.slice('chromium-'.length)));
  for (const revision of revisions) {
    for (const path of [join('chrome-linux64', 'chrome'), join('chrome-linux', 'chrome')]) {
      const executable = join(cache, revision, path);
      if (existsSync(executable)) return executable;
    }
  }
  return undefined;
}

async function launchChrome(): Promise<Browser> {
  const executablePath = process.env.CHROME_PATH || cachedChromium();
  if (executablePath) return chromium.launch({ executablePath });
  return chromium.launch({ channel: 'chrome' });
}

async function renderIcon(browser: Browser): Promise<void> {
  const page = await browser.newPage({ viewport: { width: 256, height: 256 } });
  try {
    const svg = readFileSync(join(IMAGES, 'icon.svg'), 'utf8');
    await page.setContent(`<!DOCTYPE html><html><body style="margin:0">${svg}</body></html>`);
    await page.locator('svg').screenshot({ path: join(IMAGES, 'icon.png'), omitBackground: true });
  } finally {
    await page.close();
  }
}

async function renderScreenshot(browser: Browser, language: Language, work: string): Promise<void> {
  const context = await browser.newContext({
    viewport: { width: 760, height: 600 },
    deviceScaleFactor: 2,
    locale: language.locale,
    timezoneId: language.timezoneId,
  });
  try {
    await context.clock.setFixedTime(NOW_MS);
    const panelPath = join(work, `panel.${language.name}.html`);
    const framePath = join(work, `frame.${language.name}.html`);
    writeFileSync(panelPath, panelHtml(language));
    writeFileSync(framePath, frameHtml(language, pathToFileURL(panelPath).href));

    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(pathToFileURL(framePath).href);
    const frame = page.frames().find((candidate) => candidate.url().startsWith(pathToFileURL(panelPath).href));
    if (frame === undefined) throw new Error('The panel was not loaded.');
    // The page functions are given as strings: the DOM types are not in the program of the extension host.
    await frame.waitForFunction('window.panelMessages.length > 0');

    const message: HostMessage = { type: 'update', model: buildPanelModel(VIEW, language.t, language.locale) };
    await frame.evaluate(`window.postMessage(${JSON.stringify(message)}, '*')`);
    await frame.waitForSelector('.card');
    await frame.evaluate('document.fonts.ready');
    await page.evaluate('document.fonts.ready');
    const height = Number(await frame.evaluate('document.documentElement.scrollHeight'));
    await page.addStyleTag({ content: `iframe { height: ${height}px; }` });
    if (errors.length > 0) throw new Error(`The panel failed: ${errors.join('; ')}`);
    await page.locator('.window').screenshot({ path: join(IMAGES, language.file) });
  } finally {
    await context.close();
  }
}

async function main(): Promise<void> {
  const browser = await launchChrome();
  const work = mkdtempSync(join(tmpdir(), 'ai-usage-panel-screenshots-'));
  try {
    await renderIcon(browser);
    console.log('images/icon.png');
    for (const language of LANGUAGES) {
      await renderScreenshot(browser, language, work);
      console.log(`images/${language.file}`);
    }
  } finally {
    await browser.close();
    rmSync(work, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
