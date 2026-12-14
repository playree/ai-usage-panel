import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// The fixtures come from real responses (AIUP-2): make sure no identifier slipped through
// scripts/verify/anonymize.mjs.
const root = join(import.meta.dirname, 'fixtures');

function listJson(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return listJson(path);
    return /\.jsonl?$/.test(entry.name) ? [path] : [];
  });
}

/** Identifying keys (in lower case) and the only values they may hold. */
const IDENTIFYING_KEYS = new Set([
  'email',
  'accountid',
  'chatgptaccountid',
  'userid',
  'workspacename',
  'installationid',
  'servername',
  'environmentid',
  'session_id',
  'session_name',
  'prompt_id',
  'transcript_path',
  'cwd',
  'current_dir',
  'project_dir',
  'original_cwd',
  'scratchpad_dir',
  'added_dirs',
  'scratchpad_path',
  'memory_paths',
  'additional_directories',
  'messaging_socket_path',
  'credential_expires_at',
  'codexhome',
  'git_worktree',
  'repo',
  'pr',
  'worktree',
]);

/** The fixed paths that scripts/verify/anonymize.mjs writes. Any other path may hold a real project name. */
const PLACEHOLDER_PATHS = new Set([
  '/home/user/project',
  '/home/user/other',
  '/home/user/.claude/projects/project/session.jsonl',
]);

function isPlaceholder(value: unknown): boolean {
  if (value === null) return true;
  if (Array.isArray(value)) return value.every(isPlaceholder);
  return typeof value === 'string' && (/^<[a-z-]+>$/.test(value) || PLACEHOLDER_PATHS.has(value));
}

function collect(value: unknown, path: string, found: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => collect(item, `${path}[${index}]`, found));
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (IDENTIFYING_KEYS.has(key.toLowerCase()) && !isPlaceholder(item)) found.push(`${path}.${key}`);
      collect(item, `${path}.${key}`, found);
    }
  }
}

const files = listJson(root);

describe('test/fixtures', () => {
  it('has fixtures', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files.map((file) => [relative(root, file), file]))('%s holds no identifier', (_name, file) => {
    const text = readFileSync(file, 'utf8');
    expect(text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)).toBeNull();
    const uuids = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [];
    expect(uuids.filter((uuid) => uuid !== '00000000-0000-0000-0000-000000000000')).toEqual([]);
    expect(text.match(/\/home\/(?!user[/"])[^/"]+/g)).toBeNull();
    expect(text.match(/(\/Users\/|Users\\\\)[^/\\"]+/g)).toBeNull();
    expect(text.match(/\/tmp\/[^"]*/g)).toBeNull();
    const found: string[] = [];
    const values = file.endsWith('.jsonl')
      ? text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
      : [JSON.parse(text)];
    values.forEach((value, index) => collect(value, `$[${index}]`, found));
    expect(found).toEqual([]);
  });
});
