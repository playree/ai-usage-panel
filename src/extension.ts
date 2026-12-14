import { constants as fsConstants } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as vscode from 'vscode';
import type { ProviderState } from './model';
import { ClaudeProvider } from './providers/claude/provider';
import { CodexProvider } from './providers/codex/provider';
import { findExecutable } from './providers/executable';
import { defaultCacheDirectory, UsageCache } from './services/cache';
import { RefreshScheduler, refreshIntervalMs } from './services/scheduler';
import { stateKey, summarizeState } from './summary';

const SECTION = 'aiUsagePanel';
const CODEX_EXECUTABLE_PATH = 'codex.executablePath';
const CLAUDE_EXECUTABLE_PATH = 'claude.executablePath';
const REFRESH_INTERVAL_SECONDS = 'refreshIntervalSeconds';
/** The global state key that keeps the automatic refresh of Claude stopped across windows and reloads. */
const CLAUDE_AUTO_REFRESH_STOPPED = 'claude.autoRefreshStopped';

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
 * A setting such as `aiUsagePanel.codex.executablePath` from the user settings only (including the remote machine's).
 * A value in the workspace or folder settings is never used: opening a folder must not choose a program for the
 * extension to run.
 */
function userSetting(key: string): unknown {
  return vscode.workspace.getConfiguration(SECTION).inspect<string>(key)?.globalValue;
}

function findUserExecutable(command: string, settingKey: string): ReturnType<typeof findExecutable> {
  return findExecutable({
    command,
    platform: process.platform,
    configuredPath: userSetting(settingKey),
    pathEnv: process.env.PATH,
    isExecutable: isExecutableFile,
  });
}

function workspaceFolderPaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter(({ uri }) => uri.scheme === 'file' || uri.scheme === 'vscode-remote')
    .map(({ uri }) => uri.fsPath);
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

/** Activated after VS Code has started (`onStartupFinished`): the usage is shown without opening anything. */
export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('AI Usage Panel', { log: true });
  context.subscriptions.push(log);
  log.info(`Activated (version ${context.extension.packageJSON.version})`);

  const cache = new UsageCache(defaultCacheDirectory());
  const globalStorage = context.globalStorageUri.fsPath;
  const codex = new CodexProvider({
    clientVersion: String(context.extension.packageJSON.version),
    globalStorage,
    workspaceFolders: workspaceFolderPaths,
    findExecutable: () => findUserExecutable('codex', CODEX_EXECUTABLE_PATH),
    cache,
    log,
  });
  const claude = new ClaudeProvider({
    globalStorage,
    workspaceFolders: workspaceFolderPaths,
    findExecutable: () => findUserExecutable('claude', CLAUDE_EXECUTABLE_PATH),
    cache,
    log,
    haltStore: {
      get: () => context.globalState.get<boolean>(CLAUDE_AUTO_REFRESH_STOPPED) === true,
      set: (halted) => context.globalState.update(CLAUDE_AUTO_REFRESH_STOPPED, halted ? true : undefined),
    },
  });
  context.subscriptions.push(
    codex.onDidChangeState(stateLogger(log, 'Codex')),
    claude.onDidChangeState(stateLogger(log, 'Claude')),
  );

  const interval = (): number =>
    refreshIntervalMs(vscode.workspace.getConfiguration(SECTION).get(REFRESH_INTERVAL_SECONDS));
  const codexScheduler = new RefreshScheduler(() => codex.refreshOutcome(), interval());
  // An automatic refresh of Claude does not run while it is stopped (see ClaudeProvider): only a manual one resumes it.
  const claudeScheduler = new RefreshScheduler((trigger) => claude.refreshOutcome(trigger), interval());
  const stop = (): Promise<void> => {
    codexScheduler.dispose();
    claudeScheduler.dispose();
    return Promise.all([codex.dispose(), claude.dispose()]).then(() => undefined);
  };
  stopProviders = stop;
  context.subscriptions.push({ dispose: () => void stop() });

  const restartCodex = (): void => {
    void codex.restart().then(() => codexScheduler.refreshAgain());
  };
  const restartClaude = (): void => {
    void claude.restart().then(() => claudeScheduler.refreshAgain());
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('aiUsagePanel.refresh', () =>
      Promise.all([codexScheduler.refresh('manual'), claudeScheduler.refresh('manual')]),
    ),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      restartCodex();
      restartClaude();
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`${SECTION}.${REFRESH_INTERVAL_SECONDS}`)) {
        codexScheduler.setIntervalMs(interval());
        claudeScheduler.setIntervalMs(interval());
      }
      if (event.affectsConfiguration(`${SECTION}.${CODEX_EXECUTABLE_PATH}`)) restartCodex();
      if (event.affectsConfiguration(`${SECTION}.${CLAUDE_EXECUTABLE_PATH}`)) restartClaude();
    }),
  );

  void codex
    .loadCached()
    .catch(() => undefined)
    .then(() => codexScheduler.refresh());
  void claude
    .loadCached()
    .catch(() => undefined)
    .then(() => claudeScheduler.refresh());
}

/** Waits for the child processes to exit, so that none is left after the extension stops or the window reloads. */
export async function deactivate(): Promise<void> {
  const stop = stopProviders;
  stopProviders = undefined;
  await stop?.();
}
