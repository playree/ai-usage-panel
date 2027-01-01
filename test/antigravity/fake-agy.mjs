// A stand-in for the Antigravity CLI in the tests of the Antigravity provider. `--version` prints a version,
// `usage --json` prints the anonymized output of test/fixtures/antigravity/ and `login --status` tells the sign-in.
// FAKE_AGY_MODE chooses how it behaves:
//   ok, signedOut (usage and login --status fail), offline (both fail, without saying that it is not signed in),
//   noUsage (usage fails although signed in), consumed (num_turns 1), tokens (total_tokens 5), otherCommand, garbage
//   (not JSON), noOutput (prints nothing, exit 0), failedStatus (status ERROR), badGroups (groups is not an array),
//   empty (no groups), exitCode (ok output, then exit 1), oldVersion, badVersion, hangVersion, hang (never ends usage),
//   hangUntilTerm (never ends usage, and exits with 1 when it is told to end), flood (writes more than the provider reads), slow (ok output after 1 second), hangAfterOutput (ok output,
//   then never ends), heldPipes (ok output, then ends while
//   a process it started keeps its pipes open for 4 seconds, as an MCP server may).
// Every mode writes a line with a path and an address to stderr: the provider must count it, never log it.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const mode = process.env.FAKE_AGY_MODE ?? 'ok';
const args = process.argv.slice(2).join(' ');
const hang = () => setInterval(() => undefined, 1000);
/** @param {string} message */
const fail = (message) => {
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
};

process.stderr.write('secret-stderr /home/user/.gemini/antigravity-cli secret@example.com\n');
if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true') {
  fail('the automatic update is on');
} else if (args === '--version') {
  process.stdout.write(mode === 'oldVersion' ? '1.6.6\n' : mode === 'badVersion' ? 'agy\n' : '1.6.7\n');
  if (mode === 'hangVersion') hang();
} else if (args === 'login --status') {
  if (mode === 'signedOut') fail("not signed in; run 'agy login' to sign in");
  else if (mode === 'offline') fail('could not verify saved credentials: Post "https://example.com/token": connection refused');
  else process.stdout.write('Signed in as secret@example.com (Google OAuth).\n');
} else if (args === 'usage --json') {
  const ok = JSON.parse(readFileSync(new URL('../fixtures/antigravity/usage.json', import.meta.url), 'utf8'));
  /** @param {unknown} output */
  const print = (output) => process.stdout.write(`${JSON.stringify(output)}\n`);
  switch (mode) {
    case 'signedOut':
      fail('Please sign in to view account usage.');
      break;
    case 'offline':
    case 'noUsage':
      fail('retrieving quota summary: connection refused');
      break;
    case 'consumed':
      print({ ...ok, num_turns: 1 });
      break;
    case 'tokens':
      print({ ...ok, usage: { ...ok.usage, total_tokens: 5 } });
      break;
    case 'otherCommand':
      print({ ...ok, command: undefined });
      break;
    case 'garbage':
      process.stdout.write('not json\n');
      break;
    case 'noOutput':
      break;
    case 'failedStatus':
      print({ ...ok, status: 'ERROR' });
      break;
    case 'badGroups':
      print({ ...ok, command: { name: 'usage', data: { groups: {} } } });
      break;
    case 'empty':
      print({ ...ok, command: { name: 'usage', data: { groups: [] } } });
      break;
    case 'exitCode':
      print(ok);
      process.exitCode = 1;
      break;
    case 'hangAfterOutput':
      print(ok);
      hang();
      break;
    case 'hang':
      hang();
      break;
    case 'hangUntilTerm':
      process.on('SIGTERM', () => process.exit(1));
      hang();
      break;
    case 'flood':
      process.stdout.write('x'.repeat(256 * 1024));
      break;
    case 'heldPipes':
      spawn(process.execPath, ['-e', 'setTimeout(() => undefined, 4000)'], { cwd: tmpdir(), stdio: ['ignore', 'inherit', 'inherit'] }).unref();
      print(ok);
      break;
    case 'slow':
      setTimeout(() => print(ok), 1000);
      break;
    default:
      print(ok);
  }
} else {
  fail('unexpected arguments');
  process.exitCode = 2;
}
