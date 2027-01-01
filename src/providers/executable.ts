import * as path from 'node:path';

/*
 * Finds a CLI to start (`codex` for `codex app-server`, `claude` for `claude -p /usage`, `agy` for `agy usage`). Only the user's own setting
 * and PATH are used: a path from workspace settings is never read (the caller passes only the user-level value), so
 * opening a folder cannot make the extension run a program of the folder's choice. Nothing else is searched, such as
 * the copy of `claude` inside the Claude Code extension, whose place is internal to that extension.
 */

export type ExecutableLookup = {
  /** The name of the command without an extension, such as `codex`. */
  command: string;
  platform: NodeJS.Platform;
  /** `aiUsagePanel.<provider>.executablePath` from the user settings only. */
  configuredPath: unknown;
  /** The PATH environment variable. */
  pathEnv: string | undefined;
  /** Whether the path is a file that can be run. Never throws. */
  isExecutable: (file: string) => Promise<boolean>;
};

/**
 * - `found`: start this file directly (without a shell).
 * - `notFound`: no CLI where it was looked for (the setting, or else PATH).
 * - `unsupportedShim`: on Windows, only a script shim of npm (such as `codex.cmd`) was found. It cannot be started without
 *   a shell (EINVAL), and no shell is used: Git Bash turns `/usage` into a path (see docs/verification.md).
 *
 * `ignoredSetting` is set when the setting was not empty but not an absolute path, so PATH was used instead.
 */
export type ExecutableResult =
  | { kind: 'found'; path: string; source: 'setting' | 'path'; ignoredSetting: boolean }
  | { kind: 'notFound'; source: 'setting' | 'path'; ignoredSetting: boolean }
  | { kind: 'unsupportedShim'; source: 'setting' | 'path'; ignoredSetting: boolean };

/** Keeps only the standard binary name. Any directory or custom filename can contain private information. */
export function executablePathForLog(file: string, command: string): string {
  const name = path.basename(file).toLowerCase();
  if (name === command) return `<redacted>/${command}`;
  if (name === `${command}.exe`) return `<redacted>/${command}.exe`;
  return '<redacted>';
}

const WINDOWS_SHIM_EXTENSIONS = ['.cmd', '.bat', '.ps1'];

export async function findExecutable(lookup: ExecutableLookup): Promise<ExecutableResult> {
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
    // A path the user chose is not replaced by another one from PATH.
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
    const candidate = paths.join(directory, windows ? `${lookup.command}.exe` : lookup.command);
    if (await lookup.isExecutable(candidate)) return { kind: 'found', path: candidate, source: 'path', ignoredSetting };
    if (windows && !shimFound) {
      for (const extension of WINDOWS_SHIM_EXTENSIONS) {
        if (await lookup.isExecutable(paths.join(directory, `${lookup.command}${extension}`))) {
          shimFound = true;
          break;
        }
      }
    }
  }
  return { kind: shimFound ? 'unsupportedShim' : 'notFound', source: 'path', ignoredSetting };
}
