import * as vscode from 'vscode';
import type { UsageManager } from '../services/usageManager';
import { dateTimeFormatter, type PercentDisplay } from '../time';
import { enabledProviders, nextTextChangeMs, refreshButton, refreshingIcon, statusBarText, statusBarTooltip } from './statusBar';

const MINUTE_MS = 60_000;
export const STATUS_BAR_ENABLED = 'statusBar.enabled';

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
    /** The command of the refresh button in the tooltip. */
    private readonly refreshCommand: string,
    /** `aiUsagePanel.staleAfterMinutes` in milliseconds. The caller redraws the views when it changes. */
    private readonly staleAfterMs: () => number,
    /** `aiUsagePanel.percentDisplay`. The caller redraws the views when it changes. */
    private readonly percentDisplay: () => PercentDisplay,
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
    const providers = enabledProviders(view);
    this.stopTimer();
    if (providers.length === 0) {
      this.item.hide();
      return;
    }
    const now = Date.now();
    const staleAfterMs = this.staleAfterMs();
    const display = this.percentDisplay();
    const text = statusBarText(view, now, staleAfterMs, providers, display);
    this.item.text = `${refreshingIcon(view, providers)}${text}`;
    // The text does not say whether the numbers are used or left: the label does.
    const kind = display === 'used' ? vscode.l10n.t('Used') : vscode.l10n.t('Remaining');
    this.item.accessibilityInformation = { label: `AI Usage Panel ${kind} ${text}` };
    const tooltip = new vscode.MarkdownString(
      [
        statusBarTooltip(view, now, vscode.l10n.t, this.formatDateTime, staleAfterMs, providers, display),
        refreshButton(view, vscode.l10n.t, this.refreshCommand, providers),
      ].join('\n\n---\n\n'),
    );
    tooltip.supportThemeIcons = true;
    // For the place and the size of the refresh button.
    tooltip.supportHtml = true;
    // Names from the CLIs are escaped, HTML included (see escapeMarkdown); even so, no other command can be run from the
    // tooltip.
    tooltip.isTrusted = { enabledCommands: [this.refreshCommand] };
    this.item.tooltip = tooltip;
    this.item.show();
    const next = nextTextChangeMs(view, now, staleAfterMs, providers);
    this.timer = setTimeout(() => this.update(), Math.max(0, Math.min(MINUTE_MS, next === null ? MINUTE_MS : next - now)));
  }
}
