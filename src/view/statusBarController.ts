import * as vscode from 'vscode';
import { PROVIDERS } from '../model';
import type { UsageManager } from '../services/usageManager';
import { nextTextChangeMs, statusBarText, statusBarTooltip } from './statusBar';

const MINUTE_MS = 60_000;
export const STATUS_BAR_ENABLED = 'statusBar.enabled';

/** The local date and time of a reset, such as "Mon, 12/14, 15:30", in the display language of VS Code. */
export function dateTimeFormatter(language: string): (ms: number) => string {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat(language, { weekday: 'short', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    format = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  return (ms) => format.format(ms);
}

/**
 * The status bar item. It is updated when a state changes, when a window is reset or the values become stale, and at
 * least every minute (for the times in the tooltip). It is shown only while `aiUsagePanel.statusBar.enabled` is on and
 * at least one provider is turned on; a provider that is off is left out.
 */
export class StatusBarController implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly subscriptions: vscode.Disposable[] = [];
  private timer: NodeJS.Timeout | undefined;
  private readonly formatDateTime = dateTimeFormatter(vscode.env.language);

  constructor(
    private readonly manager: UsageManager,
    private readonly section: string,
    openPanelCommand: string,
    /** `aiUsagePanel.staleAfterMinutes` in milliseconds. The caller redraws the views when it changes. */
    private readonly staleAfterMs: () => number,
  ) {
    this.item = vscode.window.createStatusBarItem('aiUsagePanel.status', vscode.StatusBarAlignment.Right, 100);
    this.item.name = 'AI Usage Panel';
    this.item.command = openPanelCommand;
    this.subscriptions.push(
      this.item,
      manager.onDidChange(() => this.update()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(`${section}.${STATUS_BAR_ENABLED}`)) this.applyEnabled();
      }),
    );
    this.applyEnabled();
  }

  dispose(): void {
    this.stopTimer();
    for (const subscription of this.subscriptions) subscription.dispose();
  }

  private get enabled(): boolean {
    return vscode.workspace.getConfiguration(this.section).get<boolean>(STATUS_BAR_ENABLED, true) !== false;
  }

  private applyEnabled(): void {
    if (this.enabled) {
      this.update();
    } else {
      this.stopTimer();
      this.item.hide();
    }
  }

  private stopTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private update(): void {
    if (!this.enabled) return;
    const view = this.manager.view;
    const providers = PROVIDERS.filter((provider) => view.enabled[provider]);
    this.stopTimer();
    if (providers.length === 0) {
      this.item.hide();
      return;
    }
    const now = Date.now();
    const staleAfterMs = this.staleAfterMs();
    const text = statusBarText(view, now, staleAfterMs, providers);
    this.item.text = text;
    this.item.accessibilityInformation = { label: `AI Usage Panel ${text}` };
    const tooltip = new vscode.MarkdownString(
      statusBarTooltip(view, now, vscode.l10n.t, this.formatDateTime, staleAfterMs, providers),
    );
    tooltip.supportThemeIcons = true;
    this.item.tooltip = tooltip;
    this.item.show();
    const next = nextTextChangeMs(view, now, staleAfterMs, providers);
    this.timer = setTimeout(() => this.update(), Math.max(0, Math.min(MINUTE_MS, next === null ? MINUTE_MS : next - now)));
  }
}
