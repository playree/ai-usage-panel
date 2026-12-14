#!/usr/bin/env node
// Verification only (AIUP-2): anonymizes a captured JSON file before it goes into the repository.
//
// Usage: node scripts/verify/anonymize.mjs <input.json|input.jsonl> <output>
//
// A .jsonl input is anonymized line by line (one JSON value per line, as in stream-json).
//
// Replaces the values of identifying keys (e-mail, account, user, session, paths, repository,
// host) with placeholders, and every e-mail address, UUID, home directory, user name and host name
// found in any other string. Keeps the structure, numbers, booleans and nulls, so the result still
// works as a test fixture. Read the output before committing it: the rules are a safety net, not a
// guarantee.
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { SENSITIVE_KEYS } from './sensitive-keys.mjs';

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Matches a name only as a whole path segment or a whole string. */
const segment = (/** @type {string} */ name) => new RegExp(`(?<=^|[/\\\\])${escapeRegExp(name)}(?=$|[/\\\\])`, 'g');

const replacements = /** @type {[RegExp, string][]} */ ([
  [EMAIL, '<email>'],
  [UUID, ZERO_UUID],
  ...(homedir().length > 1 ? /** @type {[RegExp, string][]} */ ([[new RegExp(escapeRegExp(homedir()), 'g'), '/home/user']]) : []),
  [/\/tmp\/[^\s"']*/g, '<tmp-path>'],
  [segment(userInfo().username), 'user'],
  [segment(hostname()), 'host'],
]);

/** @param {string} value */
function scrubString(value) {
  let result = value;
  for (const [pattern, replacement] of replacements) result = result.replace(pattern, replacement);
  return result;
}

/**
 * @param {unknown} value
 * @param {string} placeholder
 * @returns {unknown}
 */
function replaceWith(value, placeholder) {
  if (value === null) return null;
  if (Array.isArray(value)) return value.map((item) => replaceWith(item, placeholder));
  return placeholder;
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function anonymize(value) {
  if (typeof value === 'string') return scrubString(value);
  if (Array.isArray(value)) return value.map(anonymize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const placeholder = SENSITIVE_KEYS.get(key.toLowerCase());
        return [scrubString(key), placeholder === undefined ? anonymize(item) : replaceWith(item, placeholder)];
      }),
    );
  }
  return value;
}

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  process.stderr.write('Usage: node scripts/verify/anonymize.mjs <input.json|input.jsonl> <output>\n');
  process.exit(2);
}
const text = readFileSync(input, 'utf8');
if (input.endsWith('.jsonl')) {
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  writeFileSync(output, lines.map((line) => `${JSON.stringify(anonymize(JSON.parse(line)))}\n`).join(''));
} else {
  writeFileSync(output, `${JSON.stringify(anonymize(JSON.parse(text)), null, 2)}\n`);
}
