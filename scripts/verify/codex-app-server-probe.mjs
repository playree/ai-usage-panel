#!/usr/bin/env node
// Verification only (AIUP-2): reads the Codex rate limits through `codex app-server` (stdio JSON-RPC).
//
// Usage:
//   node scripts/verify/codex-app-server-probe.mjs [--codex <path>] [--repeat <n>] [--interval <seconds>]
//     [--wait <seconds>] [--timeout <seconds>] [--out <file>]
//
// Sends only initialize, initialized, account/read and account/rateLimits/read: no thread is
// started and no prompt is sent. --out creates a new raw transcript file (it holds the e-mail address
// and the account ID: keep it outside the repository and pass it through anonymize.mjs). The summary
// printed to stdout holds no identifiers.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`Missing value for ${arg}`);
    options[arg.slice(2)] = value;
    i++;
  }
  /** @param {string} name @param {number} fallback @param {number} min */
  const number = (name, fallback, min) => {
    const value = options[name] === undefined ? fallback : Number(options[name]);
    if (!Number.isFinite(value) || value < min) throw new Error(`--${name} must be a number >= ${min}`);
    return value;
  };
  return {
    codex: options.codex ?? 'codex',
    repeat: number('repeat', 1, 1),
    interval: number('interval', 2, 0),
    wait: number('wait', 2, 0),
    timeout: number('timeout', 20, 1),
    out: options.out,
  };
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const options = parseArgs(process.argv.slice(2));
const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

/** @type {{ at: string, direction: 'sent' | 'received' | 'stderr' | 'exit', message: unknown }[]} */
const transcript = [];
/** @param {'sent' | 'received' | 'stderr' | 'exit'} direction @param {unknown} message */
const record = (direction, message) => transcript.push({ at: new Date().toISOString(), direction, message });

const codex = basename(options.codex) === options.codex ? options.codex : resolve(options.codex);
const cwd = mkdtempSync(join(tmpdir(), 'ai-usage-panel-codex-'));
/** @type {import('node:child_process').ChildProcessWithoutNullStreams} */
let child;
try {
  child = spawn(codex, ['app-server'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
} catch (error) {
  rmSync(cwd, { recursive: true, force: true });
  throw error;
}
const closed = new Promise((resolve) => child.once('close', resolve));
/** @type {Map<number, { resolve: (value: any) => void, timer: NodeJS.Timeout }>} */
const pending = new Map();
let nextId = 1;
let exited = false;

/** @param {string} message */
function failPending(message) {
  exited = true;
  for (const { resolve, timer } of pending.values()) {
    clearTimeout(timer);
    resolve({ error: { message } });
  }
  pending.clear();
}

child.on('error', (error) => {
  record('exit', { error: String(error) });
  failPending(`spawn failed: ${error.message}`);
});
child.on('exit', (code, signal) => {
  record('exit', { code, signal });
  failPending(`app-server exited (code ${code}, signal ${signal})`);
});
createInterface({ input: child.stderr }).on('line', (line) => record('stderr', line));
createInterface({ input: child.stdout }).on('line', (line) => {
  /** @type {any} */
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    record('received', { unparsable: line });
    return;
  }
  record('received', message);
  if (typeof message.id === 'number' && !('method' in message)) {
    const entry = pending.get(message.id);
    if (entry) {
      clearTimeout(entry.timer);
      pending.delete(message.id);
      entry.resolve(message);
    }
  }
});

// A write after app-server exited fails with EPIPE: record it and fail the pending requests
// instead of crashing before the summary is printed.
child.stdin.on('error', (error) => {
  record('exit', { stdinError: String(error) });
  failPending(`stdin error: ${error.message}`);
});

/** @param {unknown} message */
function send(message) {
  record('sent', message);
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

/**
 * @param {string} method
 * @param {unknown} params
 * @returns {Promise<any>}
 */
function request(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    if (exited) {
      resolve({ error: { message: 'app-server is not running' } });
      return;
    }
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ error: { message: `timeout after ${options.timeout}s` } });
    }, options.timeout * 1000);
    pending.set(id, { resolve, timer });
    send({ method, id, params });
  });
}

/** @param {any} window */
function describeWindow(window) {
  if (!window) return null;
  return { usedPercent: window.usedPercent, windowDurationMins: window.windowDurationMins, resetsAt: window.resetsAt };
}

/** @param {any} snapshot */
function describeSnapshot(snapshot) {
  if (!snapshot) return null;
  return {
    limitId: snapshot.limitId,
    limitName: snapshot.limitName,
    planType: snapshot.planType,
    rateLimitReachedType: snapshot.rateLimitReachedType,
    primary: describeWindow(snapshot.primary),
    secondary: describeWindow(snapshot.secondary),
  };
}

/** @type {Record<string, unknown>} */
const summary = { codex: options.codex };
try {
  const init = await request('initialize', {
    clientInfo: { name: 'ai-usage-panel', title: 'AI Usage Panel', version: packageJson.version },
    capabilities: null,
  });
  if (init.error) process.exitCode = 1;
  summary.initialize = init.error ? { error: init.error } : { platformOs: init.result?.platformOs, userAgent: init.result?.userAgent };
  if (!init.error) {
    send({ method: 'initialized' });
    const account = await request('account/read', {});
    summary.account = account.error
      ? { error: account.error }
      : {
          type: account.result?.account?.type ?? null,
          planType: account.result?.account?.planType ?? null,
          requiresOpenaiAuth: account.result?.requiresOpenaiAuth,
        };
    /** @type {unknown[]} */
    const reads = [];
    for (let i = 0; i < options.repeat; i++) {
      if (i > 0) await sleep(options.interval * 1000);
      const limits = await request('account/rateLimits/read', { excludeResetCreditDetails: true });
      if (limits.error) {
        reads.push({ error: limits.error });
        continue;
      }
      const byLimitId = limits.result?.rateLimitsByLimitId;
      reads.push({
        ordinaryUsageAllowed: limits.result?.ordinaryUsageAllowed,
        rateLimits: describeSnapshot(limits.result?.rateLimits),
        rateLimitsByLimitId: byLimitId
          ? Object.fromEntries(Object.entries(byLimitId).map(([key, value]) => [key, describeSnapshot(value)]))
          : null,
      });
    }
    summary.rateLimitsReads = reads;
    await sleep(options.wait * 1000);
  }
} finally {
  child.stdin.end();
  child.kill();
  await closed;
  rmSync(cwd, { recursive: true, force: true });
}

summary.receivedNotifications = transcript
  .filter((entry) => entry.direction === 'received')
  .map((entry) => /** @type {any} */ (entry.message))
  .filter((message) => typeof message?.method === 'string' && !('id' in message))
  .map((message) => message.method);
summary.sentMethods = transcript
  .filter((entry) => entry.direction === 'sent')
  .map((entry) => /** @type {any} */ (entry.message).method);

if (options.out) {
  writeFileSync(options.out, `${JSON.stringify({ codex: options.codex, platform: process.platform, transcript }, null, 2)}\n`, {
    mode: 0o600,
    flag: 'wx',
  });
}
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
