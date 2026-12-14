import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

export type WorkDirectory = { path: string; cleanup?: () => Promise<void> };

/** Resolve symlinks in the existing part of a path, including before global storage has been created. */
async function resolvePath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if (parent === path || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return join(await resolvePath(parent), basename(path));
  }
}

function isWithin(root: string, path: string): boolean {
  // macOS normally uses case-insensitive volumes. On Windows path.relative already ignores case.
  const candidate = process.platform === 'darwin' ? relative(root.toLowerCase(), path.toLowerCase()) : relative(root, path);
  return !isAbsolute(candidate) && candidate !== '..' && !candidate.startsWith(`..${sep}`);
}

/** Use global storage if it is outside all open folders, or a fresh temporary directory outside them. */
export async function prepareWorkDirectory(
  globalStorage: string,
  workspaceFolders: readonly string[],
  temporaryRoot = tmpdir(),
): Promise<WorkDirectory | null> {
  const workspacePaths = [...workspaceFolders, ...(await Promise.all(workspaceFolders.map(resolvePath)))];
  const outsideWorkspace = (path: string): boolean => workspacePaths.every((folder) => !isWithin(folder, path));

  const storage = await resolvePath(globalStorage);
  if (outsideWorkspace(globalStorage) && outsideWorkspace(storage)) {
    await mkdir(storage, { recursive: true });
    const resolved = await realpath(storage);
    if (outsideWorkspace(resolved)) return { path: resolved };
  }

  if (!isAbsolute(temporaryRoot) || !outsideWorkspace(temporaryRoot)) return null;
  const temp = await realpath(temporaryRoot);
  if (!outsideWorkspace(temp)) return null;
  const path = await mkdtemp(join(temp, 'ai-usage-panel-codex-'));
  return { path, cleanup: () => rm(path, { recursive: true, force: true }) };
}
