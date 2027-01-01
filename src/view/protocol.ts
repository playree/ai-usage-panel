import { PROVIDERS, type Provider } from '../model';
import type { PercentDisplay } from '../time';

/*
 * The messages between the extension host and the webview of the panel. The host sends the values and the translated
 * strings; the webview works out the percentages and times itself every second, without asking the host.
 */

/** Why a card cannot show current values. */
export type NoticeKind = 'stopped' | 'notConfigured' | 'unauthenticated' | 'unsupported' | 'error';

/**
 * What a button of a notice does. The webview sends only these names: the extension host does the rest (the URL to
 * open and the setting to show are its own), so the webview cannot make it open or run anything else.
 * - `refresh`: refresh this provider now (a verified refresh resumes an automatic refresh that was stopped).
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

/** What the button of the welcome block does: open the settings, or refresh every provider that is on. */
export type WelcomeAction = 'openSettings' | 'refreshAll';

/**
 * Shown above the cards (or in their place):
 * - `setup`: no CLI of a provider that is on can be used yet, typically at the first start.
 * - `noneEnabled`: every provider is turned off in the settings: no card is shown.
 * - `notRead`: the usage is read only on demand and has never been read.
 */
export type WelcomeModel = {
  kind: 'setup' | 'noneEnabled' | 'notRead';
  title: string;
  message: string;
  /** The button, which sends the message of its action; null when there is none. */
  button: { action: WelcomeAction; label: string } | null;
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
  /** Whether the percentages show how much is used or how much is left. */
  percentDisplay: PercentDisplay;
  /** The display language of VS Code, for the reset dates. */
  language: string;
  /** The English messages the webview uses, with their translations. */
  strings: Record<string, string>;
};

export type HostMessage = { type: 'update'; model: PanelModel };

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'action'; provider: Provider; action: NoticeAction }
  | { type: WelcomeAction };

export function isWebviewMessage(value: unknown): value is WebviewMessage {
  if (value === null || typeof value !== 'object' || !('type' in value)) return false;
  switch (value.type) {
    case 'ready':
    case 'openSettings':
    case 'refreshAll':
      return true;
    case 'action':
      return (
        'provider' in value &&
        (PROVIDERS as readonly unknown[]).includes(value.provider) &&
        'action' in value &&
        (NOTICE_ACTIONS as readonly unknown[]).includes(value.action)
      );
    default:
      return false;
  }
}
