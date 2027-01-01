#!/usr/bin/env node
// Verification only (AIUP-23): reads the Google Antigravity usage limits with `agy usage` of the Antigravity CLI.
//
// Usage:
//   node scripts/verify/agy-usage-probe.mjs [--agy <path>] [--cwd <dir>] [--timeout <seconds>] [--out <file>]
//
// Runs `agy usage --json` without a shell. The summary shows the limits and whether the run used none of them.
// The CLI starts the MCP servers set up by the user. Output on stderr is counted, not shown.
// --out creates a new raw capture file (keep it outside the repository and pass it through anonymize.mjs).
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, resolve as resolvePath } from 'node:path';

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!['--agy', '--cwd', '--timeout', '--out'].includes(arg)) throw new Error(`Unexpected argument: ${arg}`);
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`Missing value for ${arg}`);
    options[arg.slice(2)] = value;
    i++;
  }
  const timeout = Number(options.timeout ?? 30);
  if (!Number.isFinite(timeout) || timeout < 1 || timeout > 3600) throw new Error('--timeout must be a number from 1 to 3600');
  return { agy: options.agy ?? 'agy', cwd: options.cwd ?? tmpdir(), timeout, out: options.out };
}

const options = parseArgs(process.argv.slice(2));
// A relative path with a separator is resolved against the caller's directory, before cwd changes.
// A bare name such as `agy` is left to the PATH lookup.
const agy = basename(options.agy) === options.agy ? options.agy : resolvePath(options.agy);
const args = ['usage', '--json'];

/** @type {{ stdout: string, stderr: string, code: number | null, signal: string | null, error: string | null, timedOut: boolean }} */
const run = await new Promise((resolve) => {
  const child = spawn(agy, args, {
    cwd: options.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  });
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  /** @type {NodeJS.Timeout | undefined} */
  let killTimer;
  const finish = (/** @type {Omit<typeof run, 'stdout' | 'stderr' | 'timedOut'>} */ outcome) => {
    clearTimeout(timer);
    clearTimeout(killTimer);
    // Let go of the pipes, which a descendant of agy may still hold open.
    child.stdout.destroy();
    child.stderr.destroy();
    resolve({ stdout, stderr, timedOut, ...outcome });
  };
  // SIGTERM first, then SIGKILL, and stop waiting even if the pipes stay open.
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
    killTimer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ code: null, signal: 'SIGKILL', error: 'timeout' });
    }, 5000);
  }, options.timeout * 1000);
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  child.on('error', (error) => finish({ code: null, signal: null, error: String(error) }));
  child.on('close', (code, signal) => finish({ code, signal, error: null }));
});

/** @type {any} */
let output = null;
try {
  output = JSON.parse(run.stdout);
} catch {
  // Nothing was printed (not signed in, no network), or it is not JSON.
}

const summary = {
  agy,
  exit: { code: run.code, signal: run.signal, error: run.error, timedOut: run.timedOut },
  stdoutBytes: Buffer.byteLength(run.stdout),
  stderrLines: run.stderr.split('\n').filter((line) => line.trim() !== '').length,
  status: output?.status ?? null,
  command: output?.command?.name ?? null,
  num_turns: output?.num_turns ?? null,
  total_tokens: output?.usage?.total_tokens ?? null,
  // True only when the answer is that of the usage command and it took no turn and no token.
  consumedNothing: output?.command?.name === 'usage' && output.num_turns === 0 && output.usage?.total_tokens === 0,
  groups:
    output?.command?.data?.groups?.map((/** @type {any} */ group) => ({
      name: group.name,
      buckets: group.buckets?.map((/** @type {any} */ { id, window, remaining_fraction, reset_time, disabled }) => ({
        id,
        window,
        remaining_fraction,
        reset_time,
        disabled,
      })),
    })) ?? null,
};

if (options.out) writeFileSync(options.out, run.stdout, { mode: 0o600, flag: 'wx' });
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
if (run.code !== 0 || run.timedOut || summary.status !== 'SUCCESS' || !summary.consumedNothing || !summary.groups) {
  process.exitCode = 1;
}
