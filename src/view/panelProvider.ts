import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { Provider } from '../model';
import type { UsageManager } from '../services/usageManager';
import type { PercentDisplay } from '../time';
import { isWebviewMessage, type HostMessage, type NoticeAction } from './protocol';
import { buildPanelModel } from './viewModel';

export const PANEL_VIEW_ID = 'aiUsagePanel.panel';

export type PanelActions = {
  /** A button of a notice of the provider's card. */
  runNoticeAction: (provider: Provider, action: NoticeAction) => void;
  openSettings: () => void;
  /** Refreshes every provider that is on. */
  refreshAll: () => void;
  /** `aiUsagePanel.staleAfterMinutes` in milliseconds. */
  staleAfterMs: () => number;
  /** `aiUsagePanel.percentDisplay`. */
  percentDisplay: () => PercentDisplay;
};

/**
 * The panel in the Activity Bar: a webview with a script and a stylesheet of this extension only (the Content Security
 * Policy allows nothing else). The webview is sent the values when it loads and when they change; it updates the times
 * itself while it is shown.
 */
export class UsagePanelProvider implements vscode.WebviewViewProvider {
  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly manager: UsageManager,
    private readonly actions: PanelActions,
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    const { webview } = webviewView;
    const dist = vscode.Uri.joinPath(this.extensionUri, 'dist');
    webview.options = { enableScripts: true, enableCommandUris: false, localResourceRoots: [dist] };
    webview.html = this.html(webview, dist);

    const post = (): void => {
      if (!webviewView.visible) return;
      const message: HostMessage = {
        type: 'update',
        model: buildPanelModel(this.manager.view, vscode.l10n.t, vscode.env.language, this.actions.staleAfterMs(), this.actions.percentDisplay()),
      };
      void webview.postMessage(message);
    };
    const subscriptions = [
      this.manager.onDidChange(post),
      // A hidden webview misses the updates: it is sent the values again when it is shown.
      webviewView.onDidChangeVisibility(post),
      webview.onDidReceiveMessage((message: unknown) => {
        if (!isWebviewMessage(message)) return;
        switch (message.type) {
          case 'ready':
            post();
            break;
          case 'action':
            this.actions.runNoticeAction(message.provider, message.action);
            break;
          case 'openSettings':
            this.actions.openSettings();
            break;
          case 'refreshAll':
            this.actions.refreshAll();
            break;
        }
      }),
    ];
    webviewView.onDidDispose(() => {
      for (const subscription of subscriptions) subscription.dispose();
    });
  }

  private html(webview: vscode.Webview, dist: vscode.Uri): string {
    const nonce = randomBytes(16).toString('base64');
    const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'panel.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'panel.css'));
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `img-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    const language = vscode.env.language.replace(/[^A-Za-z0-9-]/g, '');
    return `<!DOCTYPE html>
<html lang="${language}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style.toString()}">
</head>
<body>
<main id="root"></main>
<script nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
  }
}
