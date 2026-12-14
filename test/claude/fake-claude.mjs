// A stand-in for the Claude Code CLI in the tests of the Claude provider. `--version` prints a version and
// `-p /usage ...` prints the anonymized stream-json of test/fixtures/claude/. FAKE_CLAUDE_MODE chooses how it behaves:
//   ok, unauthenticated, apiKey, bedrock, noInit (no report and no init line), consumed (num_turns 1),
//   costly (total_cost_usd > 0), notLocal (no local_command), noResult, isError (result is_error), garbage (a line
//   that is not JSON before the output), badLimits (limits is not an array), empty (limits is []), oldVersion,
//   badVersion, nonzeroVersion, hangVersion, missingReport, badAuth, hang (never ends /usage),
//   ignoreSigterm (hang, and keeps running after SIGTERM), flood (writes more
//   than the provider reads), exitCode (ok output, then exit 1), slow (ok output after 3.5 seconds, longer than the
//   default wait for a lock), hangAfterResult (ok output, then never ends).
// Every mode writes a line with a path and an ID to stderr: the provider must count it, never log it.
import { readFileSync } from 'node:fs';

const mode = process.env.FAKE_CLAUDE_MODE ?? 'ok';
const args = process.argv.slice(2);

/** @param {string} name @returns {Record<string, any>[]} */
const fixture = (name) =>
  readFileSync(new URL(`../fixtures/claude/${name}`, import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
/** @param {unknown[]} messages */
const print = (messages) => process.stdout.write(messages.map((message) => `${JSON.stringify(message)}\n`).join(''));
const hang = () => setInterval(() => undefined, 1000);

process.stderr.write('secret-stderr /home/user/.claude/projects/session 0123\n');

if (args[0] === '--version') {
  if (mode === 'oldVersion') process.stdout.write('2.1.345 (Claude Code)\n');
  else if (mode === 'badVersion') process.stdout.write('Claude Code\n');
  else process.stdout.write('2.1.346 (Claude Code)\n');
  if (mode === 'nonzeroVersion') process.exitCode = 1;
  if (mode === 'hangVersion') hang();
} else if (args.join(' ') === '--safe-mode auth status') {
  const auth = {
    loggedIn: mode !== 'unauthenticated',
    authMethod: { unauthenticated: 'none', apiKey: 'api_key', bedrock: 'third_party' }[mode] ?? 'claude.ai',
    configDirectory: '/home/user/.claude',
    email: 'secret-auth@example.com',
  };
  process.stdout.write(mode === 'badAuth' ? 'not json\n' : JSON.stringify(auth));
  process.exitCode = auth.loggedIn ? 0 : 1;
} else {
  const expected = ['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--safe-mode'];
  if (JSON.stringify(args) !== JSON.stringify(expected)) {
    process.stderr.write('unexpected arguments\n');
    process.exit(2);
  }
  const ok = fixture('usage.stream.jsonl');
  const result = /** @type {Record<string, any>} */ (ok.find((message) => message.type === 'result'));
  const assistant = /** @type {Record<string, any>} */ (ok.find((message) => message.type === 'assistant'));
  const init = ok.filter((message) => message.type === 'system');
  switch (mode) {
    case 'unauthenticated':
      print(fixture('usage.unauthenticated.stream.jsonl'));
      break;
    case 'apiKey':
      print(fixture('usage.api-key.stream.jsonl'));
      break;
    case 'bedrock':
      print(fixture('usage.bedrock.stream.jsonl'));
      break;
    case 'noInit':
      print(fixture('usage.unauthenticated.stream.jsonl').filter((message) => message.type !== 'system'));
      break;
    case 'missingReport':
    case 'badAuth': {
      const { usage_report: _, ...withoutReport } = assistant;
      print([...init, withoutReport, result]);
      break;
    }
    case 'consumed':
      print([...init, assistant, { ...result, num_turns: 1 }]);
      break;
    case 'costly':
      print([...init, assistant, { ...result, total_cost_usd: 0.01 }]);
      break;
    case 'notLocal': {
      const { local_command: _, ...rest } = result;
      print([...init, assistant, rest]);
      break;
    }
    case 'noResult':
      print([...init, assistant]);
      break;
    case 'isError':
      print([...init, assistant, { ...result, is_error: true, subtype: 'error_during_execution' }]);
      break;
    case 'garbage':
      process.stdout.write('not json\n');
      print(ok);
      break;
    case 'badLimits':
      print([...init, { ...assistant, usage_report: { rate_limits: { limits: {} } } }, result]);
      break;
    case 'empty':
      print([...init, { ...assistant, usage_report: { rate_limits: { limits: [] } } }, result]);
      break;
    case 'hang':
      print(init);
      hang();
      break;
    case 'ignoreSigterm':
      process.on('SIGTERM', () => undefined);
      print(init);
      hang();
      break;
    case 'flood':
      process.stdout.write(`${'x'.repeat(64 * 1024)}\n`.repeat(4));
      print(ok);
      break;
    case 'exitCode':
      print(ok);
      process.exitCode = 1;
      break;
    case 'slow':
      setTimeout(() => print(ok), 3500);
      break;
    case 'hangAfterResult':
      print(ok);
      hang();
      break;
    default:
      print(ok);
  }
}
