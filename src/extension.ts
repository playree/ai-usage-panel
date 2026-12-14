import * as vscode from 'vscode';

/** Activated after VS Code has started (`onStartupFinished`): the usage is shown without opening anything. */
export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('AI Usage Panel', { log: true });
  context.subscriptions.push(log);
  log.info(`Activated (version ${context.extension.packageJSON.version})`);
}

export function deactivate(): void {
  // Everything to dispose of is in context.subscriptions.
}
