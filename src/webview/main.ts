import { describeWindow, formatDuration, formatRelative, isStale, remainingLevel, type Translate } from '../time';
import {
  fillPlaceholders,
  type CardModel,
  type HostMessage,
  type NoticeModel,
  type PanelModel,
  type WebviewMessage,
  type WelcomeModel,
  type WindowModel,
} from '../view/protocol';

/*
 * The script of the panel (plain TypeScript and DOM, no framework). It draws the cards from the values the extension
 * sends, and while the panel is shown updates the times every second by itself: it sends nothing to read the usage
 * but the refresh the user asks for.
 */

declare function acquireVsCodeApi(): { postMessage(message: WebviewMessage): void };

const vscode = acquireVsCodeApi();
const root = document.getElementById('root') as HTMLElement;
const SECOND_MS = 1000;
const MINUTE_MS = 60_000;
const UNKNOWN_TEXT = '—';
const LEVELS = ['high', 'medium', 'low'] as const;
const SVG_NS = 'http://www.w3.org/2000/svg';
/** A warning sign (the codicon "warning"), drawn inline so that no font or image is loaded. */
const WARNING_PATH =
  'M7.56 1h.88l6.54 12.26-.44.74H1.44L1 13.26 7.56 1zM8 2.28 2.28 13H13.7L8 2.28zM8.625 12v-1h-1.25v1h1.25zm-1.25-2V6h1.25v4h-1.25z';

let model: PanelModel | null = null;
/** Updates the parts of the cards that change with time. */
let updaters: Array<(nowMs: number) => void> = [];
let timer: number | undefined;
let formatDateTime: (ms: number) => string = (ms) => new Date(ms).toLocaleString();

const t: Translate = (message, ...args) => fillPlaceholders(model?.strings[message] ?? message, args);

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function warningIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('fill-rule', 'evenodd');
  path.setAttribute('d', WARNING_PATH);
  svg.append(path);
  return svg;
}

function dateTimeFormatter(language: string): (ms: number) => string {
  const options: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' };
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat(language, options);
  } catch {
    format = new Intl.DateTimeFormat(undefined, options);
  }
  return (ms) => format.format(ms);
}

function post(message: WebviewMessage): void {
  vscode.postMessage(message);
}

function renderWindow(window: WindowModel): HTMLElement {
  const row = element('div', 'window');
  const head = element('div', 'window-head');
  const label = element('span', 'window-label', window.label);
  const value = element('span', 'window-value');
  head.append(label, value);

  const bar = element('div', 'bar');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-label', `${window.label} ${t('Remaining')}`);
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  const fill = element('div', 'bar-fill');
  bar.append(fill);

  const reset = element('div', 'window-reset');
  const resetDate = window.resetsAtMs === null ? null : formatDateTime(window.resetsAtMs);
  row.append(head, bar, reset);

  updaters.push((nowMs) => {
    const view = describeWindow(window, nowMs);
    const awaiting = view.status === 'awaitingRefresh';
    row.classList.toggle('awaiting', awaiting);
    row.classList.toggle('unknown', view.remainingPercent === null);
    const remaining = view.remainingPercent;
    value.textContent = remaining === null ? UNKNOWN_TEXT : t('{0}% left', remaining);
    fill.style.width = `${remaining ?? 0}%`;
    const level = remaining === null ? null : remainingLevel(remaining);
    for (const name of LEVELS) bar.classList.toggle(`level-${name}`, name === level);
    if (remaining === null) {
      bar.removeAttribute('aria-valuenow');
      bar.setAttribute('aria-valuetext', awaiting ? t('Awaiting refresh') : t('Unknown'));
    } else {
      bar.setAttribute('aria-valuenow', String(remaining));
      bar.setAttribute('aria-valuetext', t('{0}% left', remaining));
    }
    if (awaiting && resetDate !== null) {
      reset.textContent = t('Awaiting refresh');
      reset.title = [
        t('Reset at {0}', resetDate),
        t('The reset time has passed. The new value is shown after the next refresh.'),
      ].join('\n');
    } else {
      reset.textContent =
        view.resetInMs === null ? t('Reset time unknown') : t('Resets in {0}', formatDuration(view.resetInMs, t));
      reset.title = resetDate === null ? '' : t('Resets at {0}', resetDate);
    }
  });
  return row;
}

function renderNotice(card: CardModel, notice: NoticeModel): HTMLElement {
  const box = element('div', `notice notice-${notice.kind}`);
  box.setAttribute('role', 'status');
  const label = element('div', 'notice-label');
  label.append(warningIcon(), element('span', undefined, notice.label));
  box.append(label, element('div', 'notice-message', notice.message));
  if (notice.command !== null) box.append(element('code', 'notice-command', notice.command));
  if (notice.detail !== '') box.append(element('div', 'notice-detail', notice.detail));
  const actions = element('div', 'notice-actions');
  for (const { action, label } of notice.actions) {
    const button = element('button', 'link-button', label);
    button.type = 'button';
    button.dataset.focusKey = `${card.provider}:${notice.kind}:${action}`;
    button.addEventListener('click', () => {
      post(action === 'refresh' ? { type: 'refresh' } : { type: 'action', provider: card.provider, action });
    });
    actions.append(button);
  }
  box.append(actions);
  return box;
}

function renderWelcome(welcome: WelcomeModel): HTMLElement {
  const section = element('section', `welcome welcome-${welcome.kind}`);
  section.setAttribute('aria-labelledby', 'welcome-title');
  const title = element('h2', 'welcome-title', welcome.title);
  title.id = 'welcome-title';
  section.append(title, element('p', 'welcome-message', welcome.message));
  if (welcome.settingsLabel !== null) {
    const button = element('button', 'welcome-button', welcome.settingsLabel);
    button.type = 'button';
    button.dataset.focusKey = 'welcome:settings';
    button.addEventListener('click', () => post({ type: 'openSettings' }));
    section.append(button);
  }
  return section;
}

function renderCard(card: CardModel, staleAfterMs: number): HTMLElement {
  const section = element('section', `card card-${card.provider}`);
  const titleId = `card-${card.provider}-title`;
  section.setAttribute('aria-labelledby', titleId);

  const header = element('header', 'card-header');
  const title = element('h2', 'card-title', card.title);
  title.id = titleId;
  header.append(title);
  if (card.refreshing) header.append(element('span', 'card-refreshing', t('Refreshing…')));
  section.append(header);

  for (const notice of card.notices) section.append(renderNotice(card, notice));

  const windows = element('div', 'windows');
  for (const window of card.windows) windows.append(renderWindow(window));
  section.append(windows);

  const footer = element('footer', 'card-footer');
  const updated = element('span', 'card-updated');
  const stale = element('span', 'card-stale');
  stale.append(warningIcon(), element('span', undefined, t('Stale')));
  stale.title = t('These values are older than {0} minutes.', Math.round(staleAfterMs / MINUTE_MS));
  footer.append(updated, stale);
  section.append(footer);

  updaters.push((nowMs) => {
    const observedAtMs = card.observedAtMs;
    updated.textContent = t('Last updated: {0}', observedAtMs === null ? t('Not read yet') : formatRelative(observedAtMs, nowMs, t));
    stale.hidden = observedAtMs === null || !isStale(observedAtMs, nowMs, staleAfterMs);
  });
  return section;
}

function render(): void {
  if (model === null) return;
  const focusKey = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.focusKey : undefined;
  updaters = [];
  formatDateTime = dateTimeFormatter(model.language);
  const staleAfterMs = model.staleAfterMs;
  const welcome = model.welcome === null ? [] : [renderWelcome(model.welcome)];
  root.replaceChildren(...welcome, ...model.cards.map((card) => renderCard(card, staleAfterMs)));
  tick();
  if (focusKey !== undefined) {
    for (const node of root.querySelectorAll<HTMLElement>('[data-focus-key]')) {
      if (node.dataset.focusKey === focusKey) node.focus();
    }
  }
}

function tick(): void {
  const nowMs = Date.now();
  for (const update of updaters) update(nowMs);
}

/** The timer runs only while the panel is shown: a hidden panel does no work. */
function syncTimer(): void {
  const shown = document.visibilityState === 'visible' && model !== null;
  if (shown && timer === undefined) {
    tick();
    timer = window.setInterval(tick, SECOND_MS);
  } else if (!shown && timer !== undefined) {
    window.clearInterval(timer);
    timer = undefined;
  }
}

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
  const message = event.data;
  if (message?.type !== 'update') return;
  model = message.model;
  render();
  syncTimer();
});
document.addEventListener('visibilitychange', syncTimer);
post({ type: 'ready' });
