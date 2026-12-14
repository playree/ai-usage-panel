#!/usr/bin/env node
// Verification only (AIUP-2): records the JSON that Claude Code passes to a StatusLine command.
//
// Usage (in the statusLine setting of a scratch folder, never in the repository):
//   node "<absolute path>/statusline-capture.mjs" "<absolute output directory>"
//
// Each run writes one raw file to the output directory. The raw input holds the working
// directory, the session ID and the transcript path: keep the output directory outside the
// repository and pass the files through anonymize.mjs before committing anything.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** @returns {Promise<string>} */
function readStdin() {
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

/**
 * @param {unknown} window
 * @returns {string}
 */
function formatWindow(window) {
  if (window === null || typeof window !== 'object') return '-';
  const used = /** @type {{ used_percentage?: unknown }} */ (window).used_percentage;
  return typeof used === 'number' ? `${Math.round(used)}%` : '?';
}

async function main() {
  const outDir = process.argv[2];
  const receivedAt = new Date();
  const raw = await readStdin();
  /** @type {unknown} */
  let input = null;
  let parseError = null;
  try {
    input = JSON.parse(raw);
  } catch (error) {
    parseError = String(error);
  }
  if (outDir) {
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const name = `${receivedAt.toISOString().replace(/[:.]/g, '-')}-${process.pid}.json`;
    const record = {
      receivedAt: receivedAt.toISOString(),
      platform: process.platform,
      nodeVersion: process.version,
      // Tells the terminal CLI and the VS Code extension apart, when Claude Code sets it.
      entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ?? null,
      parseError,
      input: parseError === null ? input : raw,
    };
    writeFileSync(join(outDir, name), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  }
  const limits =
    input !== null && typeof input === 'object'
      ? /** @type {{ rate_limits?: { five_hour?: unknown, seven_day?: unknown } }} */ (input).rate_limits
      : undefined;
  process.stdout.write(
    limits ? `5h ${formatWindow(limits.five_hour)} / 7d ${formatWindow(limits.seven_day)}` : 'no rate_limits',
  );
}

// Never break the status line of Claude Code: swallow every error and exit with 0.
main().catch(() => {
  process.stdout.write('capture error');
});
