import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepareWorkDirectory } from '../src/providers/workDirectory';

let root: string;
let workspace: string;
let temporaryRoot: string;

beforeEach(() => {
  // .native also expands Windows short names (such as RUNNER~1), as the realpath of fs/promises does.
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ai-usage-panel-workdir-test-')));
  workspace = join(root, 'workspace');
  temporaryRoot = join(root, 'temp');
  mkdirSync(workspace);
  mkdirSync(temporaryRoot);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('prepareWorkDirectory', () => {
  it('creates and uses global storage outside the workspace', async () => {
    const storage = join(root, 'workspace-sibling', 'storage');
    expect(await prepareWorkDirectory(storage, [workspace], temporaryRoot)).toEqual({ path: storage });
    expect(existsSync(storage)).toBe(true);
  });

  it('uses temporary storage when global storage resolves inside a workspace', async () => {
    const link = join(root, 'storage-link');
    symlinkSync(workspace, link, 'junction');
    const directory = await prepareWorkDirectory(join(link, 'storage'), [workspace], temporaryRoot);
    expect(directory).not.toBeNull();
    expect(dirname(directory!.path)).toBe(temporaryRoot);
    expect(existsSync(join(workspace, 'storage'))).toBe(false);
    await directory!.cleanup?.();
    expect(existsSync(directory!.path)).toBe(false);
  });

  it('also checks the real path of a workspace opened through a symlink', async () => {
    const alias = join(root, 'workspace-link');
    symlinkSync(workspace, alias, 'junction');
    const directory = await prepareWorkDirectory(workspace, [alias], temporaryRoot);
    expect(directory).not.toBeNull();
    expect(dirname(directory!.path)).toBe(temporaryRoot);
  });

  it('has no working directory when both locations are inside an open workspace', async () => {
    const storage = join(workspace, 'storage');
    expect(await prepareWorkDirectory(storage, [workspace, temporaryRoot], temporaryRoot)).toBeNull();
    expect(existsSync(storage)).toBe(false);
  });
});
