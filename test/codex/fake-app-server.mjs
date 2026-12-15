// A stand-in for `codex app-server` in the tests of the Codex provider. It answers with the anonymized responses of
// test/fixtures/codex/, and FAKE_CODEX_MODE chooses how it behaves:
//   ok, unauthenticated, apiKey, expired (rate limits need a new sign-in), notify (sends account/rateLimits/updated),
//   hang (never answers initialize), garbage (prints a line that is not JSON), crash (exits at start),
//   ignoreSigterm (keeps running after SIGTERM and after stdin ends), badJsonIgnoreSigterm (garbage + ignoreSigterm),
//   notifyBeforeRead (sends a notification before the second read response), notifyWhileSignedOut (notifies at startup),
//   noWindows (the main limit has neither a primary nor a secondary window).
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const mode = process.env.FAKE_CODEX_MODE ?? 'ok';

/** @param {string} name @returns {Record<string, unknown>} */
const fixture = (name) => JSON.parse(readFileSync(new URL(`../fixtures/codex/${name}`, import.meta.url), 'utf8'));
/** @param {unknown[]} messages */
const send = (...messages) => process.stdout.write(messages.map((message) => `${JSON.stringify(message)}\n`).join(''));

const rateLimitsUpdate = {
  method: 'account/rateLimits/updated',
  params: {
    rateLimits: {
      limitId: 'codex',
      limitName: null,
      primary: { usedPercent: 50, windowDurationMins: null, resetsAt: null },
      secondary: null,
      planType: null,
    },
  },
};

// Real app-server logs paths and IDs to stderr: the provider must count these lines, never log them.
process.stderr.write('2026-12-14T00:00:00.000Z ERROR codex_core: secret-stderr /home/user/.codex\n');
process.stderr.write('2026-12-14T00:00:00.000Z  WARN codex_core: secret-stderr\n');

if (mode === 'crash') process.exit(3);
const ignoreSigterm = mode === 'ignoreSigterm' || mode === 'badJsonIgnoreSigterm';
if (ignoreSigterm) {
  process.on('SIGTERM', () => undefined);
  setInterval(() => undefined, 1000);
}

let rateLimitsReads = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialized' && mode === 'notifyWhileSignedOut') send(rateLimitsUpdate);
  if (message.id === undefined) return;
  /** @param {string} name */
  const reply = (name) => send({ ...fixture(name), id: message.id });
  switch (message.method) {
    case 'initialize':
      if (mode === 'hang') return;
      if (mode === 'garbage' || mode === 'badJsonIgnoreSigterm') {
        process.stdout.write('this is not JSON\n');
        return;
      }
      reply('initialize.response.json');
      send(fixture('notification.remote-control-status-changed.json'));
      return;
    case 'account/read':
      if (mode === 'notifyWhileSignedOut') {
        setTimeout(() => reply('account-read.unauthenticated.json'), 30);
        return;
      }
      reply(
        mode === 'unauthenticated'
          ? 'account-read.unauthenticated.json'
          : mode === 'apiKey'
            ? 'account-read.api-key.json'
            : 'account-read.chatgpt.json',
      );
      return;
    case 'account/rateLimits/read': {
      if (mode === 'expired') {
        reply('rate-limits-read.unauthenticated.json');
        return;
      }
      rateLimitsReads++;
      const response =
        mode === 'noWindows'
          ? { id: message.id, result: { rateLimits: { limitId: 'codex', limitName: null, primary: null, secondary: null } } }
          : { ...fixture('rate-limits-read.chatgpt.json'), id: message.id };
      if (mode === 'notifyBeforeRead' && rateLimitsReads === 2) {
        send(rateLimitsUpdate, response);
      } else if (mode === 'notify') {
        send(response, rateLimitsUpdate);
      } else {
        send(response);
      }
      return;
    }
    default:
      send({ id: message.id, error: { code: -32601, message: 'unknown method' } });
  }
});

process.stdin.on('end', () => {
  if (!ignoreSigterm) process.exit(0);
});
