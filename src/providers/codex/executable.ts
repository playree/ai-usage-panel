import * as path from 'node:path';

/*
 * Finds the Codex CLI to start as `codex app-server`. Only the user's own setting and PATH are used: a path from
 * workspace settings is never read (the caller passes only the user-level value), so opening a folder cannot make the
 * extension run a program of the folder's choice.
 */

export type ExecutableLookup = {
  platform: NodeJS.Platform;
  /** `aiUsagePanel.codex.executablePath` from the user settings only. */
  configuredPath: unknown;
  /** The PATH environment variable. */
  pathEnv: string | undefined;
  /** Whether the path is a file that can be run. Never throws. */
  isExecutable: (file: string) => Promise<boolean>;
};

/**
 * - `found`: start this file directly (without a shell).
 * - `notFound`: no Codex CLI where it was looked for (the setting, or else PATH).
 * - `unsupportedShim`: on Windows, only a script shim of npm (`codex.cmd`) was found. Starting one needs a shell,
 *   which is not used until the way to start it is verified (AIUP-13).
 *
 * `ignoredSetting` is set when the setting was not empty but not an absolute path, so PATH was used instead.
 */
export type ExecutableResult =
  | { kind: 'found'; path: string; source: 'setting' | 'path'; ignoredSetting: boolean }
  | { kind: 'notFound'; source: 'setting' | 'path'; ignoredSetting: boolean }
  | { kind: 'unsupportedShim'; source: 'setting' | 'path'; ignoredSetting: boolean };

const WINDOWS_SHIM_EXTENSIONS = ['.cmd', '.bat', '.ps1'];

export async function findCodexExecutable(lookup: ExecutableLookup): Promise<ExecutableResult> {
  const windows = lookup.platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  // Only a blank value is treated as unset: spaces around a path are part of the file name.
  const configured =
    typeof lookup.configuredPath === 'string' && lookup.configuredPath.trim() !== '' ? lookup.configuredPath : '';

  if (configured !== '' && paths.isAbsolute(configured)) {
    const extension = paths.extname(configured).toLowerCase();
    if (windows && WINDOWS_SHIM_EXTENSIONS.includes(extension)) {
      return { kind: 'unsupportedShim', source: 'setting', ignoredSetting: false };
    }
    // A path the user chose is not replaced by another Codex from PATH.
    return (await lookup.isExecutable(configured))
      ? { kind: 'found', path: configured, source: 'setting', ignoredSetting: false }
      : { kind: 'notFound', source: 'setting', ignoredSetting: false };
  }

  const ignoredSetting = configured !== '';
  let shimFound = false;
  // Relative entries of PATH would be resolved against the working directory: skip them.
  const directories = (lookup.pathEnv ?? '')
    .split(windows ? ';' : ':')
    .map((entry) => (windows ? entry.trim().replace(/^"(.*)"$/, '$1') : entry))
    .filter((entry) => entry !== '' && paths.isAbsolute(entry));
  for (const directory of directories) {
    const candidate = paths.join(directory, windows ? 'codex.exe' : 'codex');
    if (await lookup.isExecutable(candidate)) return { kind: 'found', path: candidate, source: 'path', ignoredSetting };
    if (windows && !shimFound) {
      for (const extension of WINDOWS_SHIM_EXTENSIONS) {
        if (await lookup.isExecutable(paths.join(directory, `codex${extension}`))) {
          shimFound = true;
          break;
        }
      }
    }
  }
  return { kind: shimFound ? 'unsupportedShim' : 'notFound', source: 'path', ignoredSetting };
}
