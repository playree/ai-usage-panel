import { constants as fsConstants } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as vscode from 'vscode';
import { PROVIDER_TITLES, PROVIDERS, type Provider, type ProviderState } from './model';
import { AntigravityProvider, MIN_AUTO_INTERVAL_MS } from './providers/antigravity/provider';
import { ClaudeProvider, type ClaudeProviderOptions } from './providers/claude/provider';
import { CodexProvider } from './providers/codex/provider';
import { CLI_COMMANDS } from './providers/common';
import { findExecutable } from './providers/executable';
import { UsageRunGuard } from './providers/runGuard';
import { defaultCacheDirectory, UsageCache } from './services/cache';
import { RefreshScheduler, refreshIntervalMs, refreshMode } from './services/scheduler';
import { UsageManager, type RunObserver } from './services/usageManager';
import { stateKey, summarizeState } from './summary';
import { percentDisplay, staleAfterMs, type PercentDisplay } from './time';
import { PANEL_VIEW_ID, UsagePanelProvider } from './view/panelProvider';
import type { NoticeAction } from './view/protocol';
import { StatusBarController } from './view/statusBarController';

const SECTION = 'aiUsagePanel';
const REFRESH_MODE = 'refreshMode';
const REFRESH_INTERVAL_SECONDS = 'refreshIntervalSeconds';
const STALE_AFTER_MINUTES = 'staleAfterMinutes';
const PERCENT_DISPLAY = 'percentDisplay';
const ENABLED_SETTINGS: Readonly<Record<Provider, string>> = {
  claude: 'claude.enabled',
  codex: 'codex.enabled',
  antigravity: 'antigravity.enabled',
};
/** Antigravity is read only when the user has turned it on. */
const ENABLED_DEFAULTS: Readonly<Record<Provider, boolean>> = { claude: true, codex: true, antigravity: false };
const EXECUTABLE_PATH_SETTINGS: Readonly<Record<Provider, string>> = {
  claude: 'claude.executablePath',
  codex: 'codex.executablePath',
  antigravity: 'antigravity.executablePath',
};
/** The installation guides opened by the button of a card whose CLI was not found. */
const INSTALL_GUIDES: Readonly<Record<Provider, string>> = {
  claude: 'https://code.claude.com/docs/en/setup',
  codex: 'https://learn.chatgpt.com/docs/codex/cli',
  antigravity: 'https://antigravity.google/docs/install?tab=cli',
};
/** The order in which the providers are started and the settings are applied. */
const PROVIDER_ORDER = ['codex', 'claude', 'antigravity'] as const satisfies readonly Provider[];
/** Stop saved by the first implementation before unverified runs were recorded on disk. */
const LEGACY_CLAUDE_HALT = 'claude.autoRefreshStopped';
const REFRESH_COMMAND = 'aiUsagePanel.refresh';
const REFRESHING_CONTEXT = 'aiUsagePanel.refreshing';

let stopProviders: (() => Promise<void>) | undefined;

/** Whether the path is a file that this process may run. */
async function isExecutableFile(file: string): Promise<boolean> {
  try {
    const stat = await fsPromises.stat(file);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') await fsPromises.access(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * A setting such as `aiUsagePanel.codex.executablePath` from the user settings only. In a remote window, the value in
 * the remote settings comes before the one in the local user settings. A value in the workspace or folder settings is
 * never used: opening a folder must not choose a program for the extension to run, or make it start one by itself.
 */
function userSetting(key: string): unknown {
  return vscode.workspace.getConfiguration(SECTION).inspect<string>(key)?.globalValue;
}

function findUserExecutable(provider: Provider): ReturnType<typeof findExecutable> {
  return findExecutable({
    command: CLI_COMMANDS[provider],
    platform: process.platform,
    configuredPath: userSetting(EXECUTABLE_PATH_SETTINGS[provider]),
    pathEnv: process.env.PATH,
    isExecutable: isExecutableFile,
  });
}

function workspaceFolderPaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter(({ uri }) => uri.scheme === 'file' || uri.scheme === 'vscode-remote')
    .map(({ uri }) => uri.fsPath);
}

/**
 * The lock and the pending marker of the Claude usage runs, which also honour the stop that the first implementation
 * saved in the global state: it stops the automatic refresh until a verified run clears it.
 */
function claudeRunGuard(guard: UsageRunGuard, globalState: vscode.Memento): ClaudeProviderOptions['runGuard'] {
  const legacyHalt = (): boolean => globalState.get<boolean>(LEGACY_CLAUDE_HALT) === true;
  return {
    withLock: (operation, options) => guard.withLock(operation, options),
    isPending: async () => await guard.isPending() || legacyHalt(),
    markPending: () => guard.markPending(),
    clearPending: async () => {
      if (legacyHalt()) await globalState.update(LEGACY_CLAUDE_HALT, undefined);
      await guard.clearPending();
    },
  };
}

/** Logs a provider's state when its values change: the same values read again are not logged at every refresh. */
function stateLogger(log: vscode.LogOutputChannel, name: string): (state: ProviderState) => void {
  let lastKey = '';
  return (state) => {
    const key = stateKey(state);
    if (key !== lastKey) log.info(`${name}: ${summarizeState(state, Date.now())}`);
    lastKey = key;
  };
}

/** Logs the start and the end of each read, without the values (they are logged by stateLogger when they change). */
function runLogger(log: vscode.LogOutputChannel): RunObserver {
  return {
    started: (provider, trigger) => log.info(`${PROVIDER_TITLES[provider]}: refresh started (${trigger})`),
    finished: (provider, trigger, outcome, durationMs) =>
      log.info(`${PROVIDER_TITLES[provider]}: refresh finished (${trigger}, ${outcome}, ${(durationMs / 1000).toFixed(1)} s)`),
  };
}

/** Activated after VS Code has started (`onStartupFinished`): the usage is shown without opening anything. */
export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('AI Usage Panel', { log: true });
  context.subscriptions.push(log);
  log.info(`Activated (version ${context.extension.packageJSON.version})`);

  const configuration = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration(SECTION);
  /** Whether the usage is read at startup and at the interval. If not, no CLI is started until the user refreshes. */
  const isAutomatic = (): boolean => refreshMode(userSetting(REFRESH_MODE)) === 'auto';
  log.info(`Refresh mode: ${isAutomatic() ? 'auto' : 'manual'}`);

  const cache = new UsageCache(defaultCacheDirectory());
  const globalStorage = context.globalStorageUri.fsPath;
  const codex = new CodexProvider({
    clientVersion: String(context.extension.packageJSON.version),
    globalStorage,
    workspaceFolders: workspaceFolderPaths,
    findExecutable: () => findUserExecutable('codex'),
    cache,
    log,
    isAutomatic,
  });
  const claude = new ClaudeProvider({
    globalStorage,
    workspaceFolders: workspaceFolderPaths,
    findExecutable: () => findUserExecutable('claude'),
    cache,
    log,
    isAutomatic,
    runGuard: claudeRunGuard(new UsageRunGuard(cache.directory, 'claude'), context.globalState),
  });
  const antigravity = new AntigravityProvider({
    globalStorage,
    workspaceFolders: workspaceFolderPaths,
    findExecutable: () => findUserExecutable('antigravity'),
    cache,
    log,
    isAutomatic,
    runGuard: new UsageRunGuard(cache.directory, 'antigravity'),
  });
  context.subscriptions.push(
    codex.onDidChangeState(stateLogger(log, PROVIDER_TITLES.codex)),
    claude.onDidChangeState(stateLogger(log, PROVIDER_TITLES.claude)),
    antigravity.onDidChangeState(stateLogger(log, PROVIDER_TITLES.antigravity)),
  );

  const isEnabled = (provider: Provider): boolean => {
    const key = ENABLED_SETTINGS[provider];
    // A provider that is off by default is turned on by the user, never by the settings of a workspace.
    const enabled = ENABLED_DEFAULTS[provider] ? configuration().get<unknown>(key) : userSetting(key);
    return typeof enabled === 'boolean' ? enabled : ENABLED_DEFAULTS[provider];
  };
  const manager = new UsageManager(
    { claude, codex, antigravity },
    () => Promise.all(PROVIDER_ORDER.map((name) => providers[name].scheduler.refresh('manual'))),
    runLogger(log),
    undefined,
    Object.fromEntries(PROVIDERS.map((provider) => [provider, isEnabled(provider)])),
  );
  manager.setAutomatic(isAutomatic());
  const staleAfter = (): number => staleAfterMs(configuration().get(STALE_AFTER_MINUTES));
  const display = (): PercentDisplay => percentDisplay(configuration().get(PERCENT_DISPLAY));
  const interval = (): number => refreshIntervalMs(configuration().get(REFRESH_INTERVAL_SECONDS));
  const codexScheduler = new RefreshScheduler(
    manager.track('codex', (trigger) => codex.refreshOutcome(trigger)),
    interval(),
    undefined,
    isAutomatic(),
  );
  // An automatic refresh of Claude does not run while it is stopped (see ClaudeProvider): only a manual one resumes it.
  const claudeScheduler = new RefreshScheduler(
    manager.track(
      'claude',
      (trigger, reading) => claude.refreshOutcome(trigger, reading),
      (trigger) => trigger === 'manual' || claude.currentState.autoRefreshStopped !== true,
    ),
    interval(),
    undefined,
    isAutomatic(),
  );
  // An automatic refresh of Antigravity does not run soon after the last one, which another window may have run: it is
  // shown only once it reads.
  const antigravityScheduler = new RefreshScheduler(
    manager.track(
      'antigravity',
      (trigger, reading) => antigravity.refreshOutcome(trigger, reading),
      (trigger) => trigger === 'manual',
    ),
    interval(),
    undefined,
    isAutomatic(),
    MIN_AUTO_INTERVAL_MS,
  );
  // Called by deactivate() and by the disposal of the subscriptions: it runs once, and both wait for the same end.
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopping ??= (() => {
      manager.dispose();
      for (const name of PROVIDER_ORDER) providers[name].scheduler.dispose();
      return Promise.all(PROVIDER_ORDER.map((name) => providers[name].provider.dispose())).then(() => undefined);
    })();
    return stopping;
  };
  stopProviders = stop;
  context.subscriptions.push({ dispose: () => void stop() });

  const providers = {
    claude: { provider: claude, scheduler: claudeScheduler },
    codex: { provider: codex, scheduler: codexScheduler },
    antigravity: { provider: antigravity, scheduler: antigravityScheduler },
  } as const;
  /**
   * Stops a read that is running and reads again (a paused scheduler does not read, and in the manual mode only a
   * manual read that was stopped runs again).
   */
  const restart = (name: Provider): void => {
    const { provider, scheduler } = providers[name];
    void provider.restart().then(() => scheduler.refreshAgain());
  };
  /**
   * Reads the cached values, then refreshes at once and at the interval (only in the automatic mode), unless the
   * provider was turned off meanwhile.
   */
  const start = (name: Provider): Promise<void> => {
    const { provider, scheduler } = providers[name];
    const cached = provider.loadCached().catch(() => undefined);
    // Accept manual requests immediately, even while the cache is still loading after re-enabling a provider.
    if (!isAutomatic()) {
      void scheduler.resume();
      return cached;
    }
    return cached.then(() => {
      if (!manager.view.enabled[name]) return;
      return scheduler.isPaused ? scheduler.resume() : scheduler.refresh();
    });
  };
  /** Applies `aiUsagePanel.<provider>.enabled` and prevents further CLI launches when turned off. */
  const applyEnabled = (name: Provider): void => {
    const enabled = isEnabled(name);
    if (enabled === manager.view.enabled[name]) return;
    manager.setEnabled(name, enabled);
    log.info(`${PROVIDER_TITLES[name]}: ${enabled ? 'turned on' : 'turned off'}`);
    if (enabled) {
      void start(name);
      return;
    }
    providers[name].scheduler.pause();
    if (name === 'codex') {
      void codex.restart();
    } else {
      providers[name].provider.cancelPendingLaunches();
    }
  };
  /** Applies `aiUsagePanel.refreshMode`. Turned to auto, every provider that is on is read at once. */
  const applyRefreshMode = (): void => {
    const automatic = isAutomatic();
    if (automatic === manager.view.automatic) return;
    log.info(`Refresh mode: ${automatic ? 'auto' : 'manual'}`);
    manager.setAutomatic(automatic);
    for (const name of PROVIDER_ORDER) void providers[name].scheduler.setAutomatic(automatic);
    void codex.stopUnlessKept();
  };
  const runNoticeAction = (name: Provider, action: NoticeAction): void => {
    switch (action) {
      case 'refresh':
        void providers[name].scheduler.refresh('manual');
        break;
      case 'install':
        void vscode.env.openExternal(vscode.Uri.parse(INSTALL_GUIDES[name]));
        break;
      case 'executablePath':
        void vscode.commands.executeCommand('workbench.action.openSettings', `${SECTION}.${EXECUTABLE_PATH_SETTINGS[name]}`);
        break;
      case 'diagnostics':
        log.show(true);
        break;
    }
  };
  const openSettings = (): Thenable<unknown> =>
    vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extension.id}`);

  let refreshing = false;
  const setRefreshingContext = (): void => {
    if (manager.isRefreshing === refreshing) return;
    refreshing = manager.isRefreshing;
    void vscode.commands.executeCommand('setContext', REFRESHING_CONTEXT, refreshing);
  };
  const refreshAll = (): Promise<void> => manager.refreshAll();
  context.subscriptions.push(
    manager.onDidChange(setRefreshingContext),
    new StatusBarController(manager, SECTION, 'aiUsagePanel.openPanel', REFRESH_COMMAND, staleAfter, display),
    vscode.window.registerWebviewViewProvider(
      PANEL_VIEW_ID,
      new UsagePanelProvider(context.extensionUri, manager, {
        runNoticeAction,
        openSettings: () => void openSettings(),
        refreshAll: () => void refreshAll(),
        staleAfterMs: staleAfter,
        percentDisplay: display,
      }),
    ),
    vscode.commands.registerCommand(REFRESH_COMMAND, refreshAll),
    // Shown in place of the refresh button while a refresh runs; it is disabled, so it does nothing.
    vscode.commands.registerCommand('aiUsagePanel.refreshing', () => undefined),
    vscode.commands.registerCommand('aiUsagePanel.openPanel', () =>
      vscode.commands.executeCommand(`${PANEL_VIEW_ID}.focus`),
    ),
    vscode.commands.registerCommand('aiUsagePanel.openSettings', openSettings),
    vscode.commands.registerCommand('aiUsagePanel.openDiagnostics', () => log.show()),
    // In the manual mode, nothing else brings in the values that another window has read.
    vscode.window.onDidChangeWindowState(({ focused }) => {
      if (!focused || isAutomatic()) return;
      for (const name of PROVIDER_ORDER) {
        if (manager.view.enabled[name]) void providers[name].provider.loadCached().catch(() => undefined);
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      for (const name of PROVIDER_ORDER) restart(name);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`${SECTION}.${REFRESH_MODE}`)) applyRefreshMode();
      if (event.affectsConfiguration(`${SECTION}.${REFRESH_INTERVAL_SECONDS}`)) {
        for (const name of PROVIDER_ORDER) providers[name].scheduler.setIntervalMs(interval());
      }
      if (
        event.affectsConfiguration(`${SECTION}.${STALE_AFTER_MINUTES}`) ||
        event.affectsConfiguration(`${SECTION}.${PERCENT_DISPLAY}`)
      ) {
        manager.redraw();
      }
      for (const name of PROVIDER_ORDER) {
        if (event.affectsConfiguration(`${SECTION}.${ENABLED_SETTINGS[name]}`)) applyEnabled(name);
        if (event.affectsConfiguration(`${SECTION}.${EXECUTABLE_PATH_SETTINGS[name]}`)) restart(name);
      }
    }),
  );

  for (const name of PROVIDER_ORDER) {
    if (manager.view.enabled[name]) {
      void start(name);
    } else {
      log.info(`${PROVIDER_TITLES[name]}: turned off`);
      providers[name].scheduler.pause();
    }
  }
}

/** Waits for the child processes to exit, so that none is left after the extension stops or the window reloads. */
export async function deactivate(): Promise<void> {
  const stop = stopProviders;
  stopProviders = undefined;
  await stop?.();
}
