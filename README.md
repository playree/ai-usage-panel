# AI Usage Panel

[日本語](README.ja.md)

A VS Code extension that shows the remaining usage limits of Claude Code and Codex (the 5-hour and the weekly windows) and the time until they reset, in the status bar and in a panel of the sidebar.

> **Status:** under development. Nothing is published yet.

## What it shows

- **Status bar:** the 5-hour and the weekly limit left of each service, such as `Claude:[ 78% / 42% ] Codex:[ 64% / 85% ]`.
  - A value that is unknown, or whose window has reset and has not been read again, is shown as `—`.
  - A value older than 15 minutes (`aiUsagePanel.staleAfterMinutes`) starts with `~`.
  - The tooltip has the reset date and the time left of every limit. It also has when the values were read, and any error.
  - Click it to open the panel.
- **Panel** (AI Usage Panel in the Activity Bar): a card for Claude and for Codex.
  - Each card shows the limit left and a bar for the 5-hour and the weekly limit. It also shows the time until the reset (the reset date in the tooltip) and when the values were read.
  - The bars are green with 50% or more left, yellow with 20% or more, and red below 20%.
  - Other limits, such as the weekly limit of one model, are shown on rows of their own. They are never added to the main ones.
  - While the panel is shown, the times are updated every second on your machine, without reading the usage again.
  - Problems are told apart in words, not only by colour: a CLI that cannot be used (for example, not installed), a sign-out, a sign-in without usage limits, an error and a paused Claude refresh. Each card says what to do, with buttons for the installation guide, the path setting, a refresh and the log.
  - The title bar has buttons to refresh and to open the settings.

## How it gets the usage

### Claude Code

- The extension reads the structured output of `/usage` of the Claude Code CLI, with the sign-in you already have. It runs it in the background as `claude -p /usage --output-format stream-json --verbose --no-session-persistence --safe-mode`.
- `/usage` is handled by the CLI itself and sends no prompt.
- The extension runs it without a shell, from a folder outside your workspace, and leaves no session behind.
- It works whether you use Claude Code in a terminal or in the panel of the Claude Code extension. Either way, it needs the `claude` command (version 2.1.346 or later) on PATH or in `aiUsagePanel.claude.executablePath`.
- Only a Claude subscription has these limits. Signed out, or with an API key or a cloud provider, the extension shows that instead.
- The extension runs one usage check at a time on the same machine.
- After each run, it checks that `/usage` was handled locally (no turn and no cost).
  - If it cannot confirm this, it pauses automatic Claude refreshes across windows and after VS Code restarts.
  - Run **AI Usage Panel: Refresh Usage** in any window to verify it again. Once verified, every window resumes at its next automatic refresh.
- On Windows, only `claude.exe` is supported for now (not a script shim such as `claude.cmd`).

### Codex

- The extension reads the usage from `codex app-server`, the local JSON-RPC server of the Codex CLI, with the sign-in you already have.
- It starts the server in the background and keeps it running while VS Code is open.
- Only a ChatGPT sign-in has these limits. Signed out, or signed in with an API key, the extension shows that instead.
- On Windows, only `codex.exe` is supported for now (not the npm shim `codex.cmd`).

### What it does not do

The extension sends no prompts to the AI and uses no unofficial APIs, cookies or external servers. It does not read your tokens, and it stores no prompts, conversations or account identifiers.

## Getting started

1. Install the CLI of the service you use, and sign in with it in a terminal:
   - **Claude Code:** install the Claude Code CLI ([setup guide](https://code.claude.com/docs/en/setup)), run `claude` and sign in with your Claude account. The Claude Code extension for VS Code alone is not enough: the extension needs the `claude` command.
   - **Codex:** install the Codex CLI ([guide](https://learn.chatgpt.com/docs/codex/cli)) and run `codex login` to sign in with ChatGPT.
2. If the CLI is not on PATH, set its absolute path in `aiUsagePanel.claude.executablePath` or `aiUsagePanel.codex.executablePath` (user settings).
3. Open the panel. If a value cannot be read, its card says why:
   - the CLI was not found,
   - it is not signed in,
   - the sign-in has no usage limits (an API key or a third-party provider),
   - or the automatic refresh of Claude was stopped.

   **AI Usage Panel: Open Diagnostics** shows the log.

The extension does not rely on the sign-in of the Claude or ChatGPT desktop apps. It uses only the sign-in of the CLI.

## Settings

Changes take effect without restarting VS Code.

| Setting | Default | Description |
| --- | --- | --- |
| `aiUsagePanel.claude.enabled` | `true` | Read and show the usage limits of Claude Code. Turning it off prevents new `claude` processes. It also hides Claude from the panel and status bar. A usage check already running can finish. |
| `aiUsagePanel.claude.executablePath` | (empty) | The absolute path of the Claude Code CLI. Leave empty to find `claude` on PATH (the copy inside the Claude Code extension is not used). Only the user settings are read. A value in workspace settings is ignored. |
| `aiUsagePanel.codex.enabled` | `true` | Read and show the usage limits of Codex. When off, `codex` is not started. Codex is also left out of the panel and the status bar. |
| `aiUsagePanel.codex.executablePath` | (empty) | The absolute path of the Codex CLI. Leave empty to find `codex` on PATH. Only the user settings are read. A value in workspace settings is ignored. |
| `aiUsagePanel.refreshIntervalSeconds` | `300` | How often to read the usage limits of Claude and Codex, in seconds. The minimum is 60. A smaller value is read as 60. After a failure, the next read waits longer each time, up to 30 minutes. |
| `aiUsagePanel.staleAfterMinutes` | `15` | After how many minutes the values read last are shown as stale. |
| `aiUsagePanel.statusBar.enabled` | `true` | Show the limits left in the status bar. |

## Commands

- **AI Usage Panel: Refresh Usage** (`aiUsagePanel.refresh`): refreshes all enabled providers.
  - The refresh button in a card refreshes that provider only.
  - A verified Claude refresh resumes its automatic refreshes.
  - While a refresh runs, running it again waits for that one instead of starting another.
- **AI Usage Panel: Open Panel** (`aiUsagePanel.openPanel`): opens the panel.
- **AI Usage Panel: Open Diagnostics** (`aiUsagePanel.openDiagnostics`): opens the "AI Usage Panel" channel in the Output panel.
  - It records when each read starts and ends, its result and errors.
  - It also records each CLI's version, executable source (user setting or PATH), and redacted path.
  - The log never has prompts, conversations, working directories, e-mail addresses, account or session IDs, tokens or the raw output of the CLIs.

## License

[MIT](LICENSE)
