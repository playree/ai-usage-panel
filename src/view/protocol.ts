import type { Provider } from '../model';

/*
 * The messages between the extension host and the webview of the panel. The host sends the values and the translated
 * strings; the webview works out the remaining percentages and times itself every second, without asking the host.
 */

/** Why a card cannot show current values, in the order they are checked. */
export type NoticeKind = 'stopped' | 'notConfigured' | 'unauthenticated' | 'unsupported' | 'error';

/**
 * - `refresh`: refresh now (the automatic refresh of Claude resumes after a manual one).
 * - `guide`: show how to set up the provider (AIUP-8 fills it in; for now it opens the output channel).
 */
export type NoticeAction = 'refresh' | 'guide';

export type NoticeModel = {
  kind: NoticeKind;
  /** A short label that tells the kind apart without colour, such as "Not signed in". */
  label: string;
  message: string;
  /** The error of the last refresh, in English as logged; empty when there is none. */
  detail: string;
  action: NoticeAction;
  actionLabel: string;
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
  notice: NoticeModel | null;
};

export type PanelModel = {
  cards: CardModel[];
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
  | { type: 'guide'; provider: Provider };

/** Fills {0}-style placeholders, as vscode.l10n.t does. */
export function fillPlaceholders(message: string, args: ReadonlyArray<string | number | boolean>): string {
  return message.replace(/\{(\d+)\}/g, (match, index: string) => (args[Number(index)] ?? match).toString());
}

export function isWebviewMessage(value: unknown): value is WebviewMessage {
  if (value === null || typeof value !== 'object' || !('type' in value)) return false;
  switch (value.type) {
    case 'ready':
    case 'refresh':
      return true;
    case 'guide':
      return 'provider' in value && (value.provider === 'claude' || value.provider === 'codex');
    default:
      return false;
  }
}
