import type { Provider } from '../model';

/*
 * The messages between the extension host and the webview of the panel. The host sends the values and the translated
 * strings; the webview works out the remaining percentages and times itself every second, without asking the host.
 */

/** Why a card cannot show current values. */
export type NoticeKind = 'stopped' | 'notConfigured' | 'unauthenticated' | 'unsupported' | 'error';

/**
 * What a button of a notice does. The webview sends only these names: the extension host does the rest (the URL to
 * open and the setting to show are its own), so the webview cannot make it open or run anything else.
 * - `refresh`: refresh now (the automatic refresh of Claude resumes after a manual one).
 * - `install`: open the installation guide of the provider's CLI in the browser.
 * - `executablePath`: open the setting `aiUsagePanel.<provider>.executablePath`.
 * - `diagnostics`: open the output channel.
 */
export const NOTICE_ACTIONS = ['refresh', 'install', 'executablePath', 'diagnostics'] as const;
export type NoticeAction = (typeof NOTICE_ACTIONS)[number];

export type NoticeActionModel = { action: NoticeAction; label: string };

export type NoticeModel = {
  kind: NoticeKind;
  /** A short label that tells the kind apart without colour, such as "Not signed in". */
  label: string;
  /** What happened and what to do. */
  message: string;
  /** Localized context for the last refresh, empty when there is none. */
  detail: string;
  /** A command to run in a terminal, such as `codex login`; null when there is none. */
  command: string | null;
  actions: NoticeActionModel[];
};

/**
 * Shown above the cards (or in their place):
 * - `setup`: no CLI of a provider that is on can be used yet, typically at the first start.
 * - `noneEnabled`: both providers are turned off in the settings: no card is shown.
 */
export type WelcomeModel = {
  kind: 'setup' | 'noneEnabled';
  title: string;
  message: string;
  /** The label of the button that opens the settings; null when there is none. */
  settingsLabel: string | null;
};

export type WindowModel = {
  id: string;
  label: string;
  usedPercent: number | null;
  resetsAtMs: number | null;
};

export type CardModel = {
  provider: Provider;
  title: string;
  windows: WindowModel[];
  /** When the values shown were read by the extension; null when none were read. */
  observedAtMs: number | null;
  refreshing: boolean;
  notices: NoticeModel[];
};

export type PanelModel = {
  /** The cards of the providers that are on. */
  cards: CardModel[];
  welcome: WelcomeModel | null;
  staleAfterMs: number;
  /** The display language of VS Code, for the reset dates. */
  language: string;
  /** The English messages the webview uses, with their translations. */
  strings: Record<string, string>;
};

export type HostMessage = { type: 'update'; model: PanelModel };

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'action'; provider: Provider; action: NoticeAction }
  | { type: 'openSettings' };

/** Fills {0}-style placeholders, as vscode.l10n.t does. */
export function fillPlaceholders(message: string, args: ReadonlyArray<string | number | boolean>): string {
  return message.replace(/\{(\d+)\}/g, (match, index: string) => (args[Number(index)] ?? match).toString());
}

export function isWebviewMessage(value: unknown): value is WebviewMessage {
  if (value === null || typeof value !== 'object' || !('type' in value)) return false;
  switch (value.type) {
    case 'ready':
    case 'refresh':
    case 'openSettings':
      return true;
    case 'action':
      return (
        'provider' in value &&
        (value.provider === 'claude' || value.provider === 'codex') &&
        'action' in value &&
        (NOTICE_ACTIONS as readonly unknown[]).includes(value.action)
      );
    default:
      return false;
  }
}
