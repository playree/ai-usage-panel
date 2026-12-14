import { constants as fsConstants } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as vscode from 'vscode';
import type { ProviderState } from './model';
import { findCodexExecutable } from './providers/codex/executable';
import { CodexProvider } from './providers/codex/provider';
import { defaultCacheDirectory, UsageCache } from './services/cache';
import { RefreshScheduler, refreshIntervalMs } from './services/scheduler';
import { stateKey, summarizeState } from './summary';

const SECTION = 'aiUsagePanel';
const CODEX_EXECUTABLE_PATH = 'codex.executablePath';
const REFRESH_INTERVAL_SECONDS = 'refreshIntervalSeconds';

let stopCodex: (() => Promise<void>) | undefined;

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
 * `aiUsagePanel.codex.executablePath` from the user settings only (including the remote machine's). A value in the
 * workspace or folder settings is never used: opening a folder must not choose a program for the extension to run.
 */
function userCodexExecutablePath(): unknown {
  return vscode.workspace.getConfiguration(SECTION).inspect<string>(CODEX_EXECUTABLE_PATH)?.globalValue;
}

/** Activated after VS Code has started (`onStartupFinished`): the usage is shown without opening anything. */
export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('AI Usage Panel', { log: true });
  context.subscriptions.push(log);
  log.info(`Activated (version ${context.extension.packageJSON.version})`);

  const cache = new UsageCache(defaultCacheDirectory());
  const codex = new CodexProvider({
    clientVersion: String(context.extension.packageJSON.version),
    globalStorage: context.globalStorageUri.fsPath,
    workspaceFolders: () =>
      (vscode.workspace.workspaceFolders ?? [])
        .filter(({ uri }) => uri.scheme === 'file' || uri.scheme === 'vscode-remote')
        .map(({ uri }) => uri.fsPath),
    findExecutable: () =>
      findCodexExecutable({
        platform: process.platform,
        configuredPath: userCodexExecutablePath(),
        pathEnv: process.env.PATH,
        isExecutable: isExecutableFile,
      }),
    cache,
    log,
  });
  let lastKey = '';
  const logState = (state: ProviderState): void => {
    // The same values read again are not logged at every refresh.
    const key = stateKey(state);
    if (key !== lastKey) log.info(`Codex: ${summarizeState(state, Date.now())}`);
    lastKey = key;
  };
  context.subscriptions.push(codex.onDidChangeState(logState));

  const scheduler = new RefreshScheduler(
    async () => ((await codex.refresh()).status === 'error' ? 'failure' : 'success'),
    refreshIntervalMs(vscode.workspace.getConfiguration(SECTION).get(REFRESH_INTERVAL_SECONDS)),
  );
  const stop = (): Promise<void> => {
    scheduler.dispose();
    return codex.dispose();
  };
  stopCodex = stop;
  context.subscriptions.push({ dispose: () => void stop() });

  const restart = (): void => {
    void codex.restart().then(() => scheduler.refreshAgain());
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('aiUsagePanel.refresh', () => scheduler.refresh()),
    vscode.workspace.onDidChangeWorkspaceFolders(restart),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`${SECTION}.${REFRESH_INTERVAL_SECONDS}`)) {
        scheduler.setIntervalMs(
          refreshIntervalMs(vscode.workspace.getConfiguration(SECTION).get(REFRESH_INTERVAL_SECONDS)),
        );
      }
      if (event.affectsConfiguration(`${SECTION}.${CODEX_EXECUTABLE_PATH}`)) {
        restart();
      }
    }),
  );

  void codex
    .loadCached()
    .catch(() => undefined)
    .then(() => scheduler.refresh());
}

/** Waits for the app-server process to exit, so that none is left after the extension stops or the window reloads. */
export async function deactivate(): Promise<void> {
  const stop = stopCodex;
  stopCodex = undefined;
  await stop?.();
}
