# AI Usage Panel

[日本語](README.ja.md)

A VS Code extension that shows how much of the usage limits of Claude Code and Codex is used (the 5-hour and the weekly windows) and the time until they reset, in the status bar and in a panel of the sidebar. It can also show the limits of [Google Antigravity](#google-antigravity) when you turn that on in the settings.

![The AI Usage Panel in the sidebar and the limits used in the status bar](images/screenshot.png)

## What it shows

- **Status bar:** the 5-hour and the weekly limit used of each service, such as `Claude:[ 22% / 58% ] Codex:[ 36% / 15% ]`.
  - Set `aiUsagePanel.percentDisplay` to `remaining` to show how much is left instead, in the status bar and in the panel.
  - A value that is unknown, or whose window has reset and has not been read again, is shown as `—`.
  - A value older than 15 minutes (`aiUsagePanel.staleAfterMinutes`) starts with `~`.
  - The tooltip has the reset date and the time left of every limit. It also has when the values were read, and any error.
  - The tooltip also has a link to refresh the usage of every service that is turned on.
  - Click it to open the panel.
- **Panel** (AI Usage Panel in the Activity Bar): a card for each service that is turned on (Claude and Codex by default).
  - Each card shows the limit used (such as `22% used`) and a bar for the 5-hour and the weekly limit. It also shows the time until the reset (the reset date in the tooltip) and when the values were read.
  - The bars grow with the percentage shown. Based on the displayed value, they are green up to 50% used, yellow up to 80%, and red above 80% (50% or more left, 20% or more, and below 20%).
  - Other limits, such as the weekly limit of one model or the Claude and GPT limits of Antigravity, are shown on rows of their own. They are never added to the main ones.
  - While the panel is shown, the times are updated every second on your machine, without reading the usage again.
  - Problems are told apart in words, not only by colour: a CLI that cannot be used (for example, not installed), a sign-out, a sign-in without usage limits, an error and a paused automatic refresh. Each card says what to do, with buttons for the installation guide, the path setting, a refresh and the log.
  - The title bar has buttons to refresh and to open the settings.

## Getting started

You need the CLI of at least one of the services, signed in with a plan that has these limits: a Claude subscription (such as Pro or Max) for Claude Code, or a ChatGPT plan that includes Codex. For Google Antigravity, see also [Google Antigravity](#google-antigravity).

Install the CLI and sign in on the host where AI Usage Panel runs. In Remote SSH, WSL and Dev Containers, VS Code prefers to run the extension on the remote host when it is installed there.

1. Install **AI Usage Panel** from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=playree.ai-usage-panel), or search for it in the Extensions view of VS Code.
2. Install the CLI of the service you use, and sign in with it in a terminal:
   - **Claude Code:** install the Claude Code CLI ([setup guide](https://code.claude.com/docs/en/setup)), run `claude` and sign in with your Claude account. The Claude Code extension for VS Code alone is not enough: the extension needs the `claude` command.
   - **Codex:** install the Codex CLI ([guide](https://learn.chatgpt.com/docs/codex/cli)) and run `codex login` to sign in with ChatGPT.

   If VS Code was open while you installed the CLI, quit VS Code completely and start it again: a running VS Code does not see the updated PATH.
3. If the CLI is not on the extension host's PATH, set its absolute path in `aiUsagePanel.claude.executablePath` or `aiUsagePanel.codex.executablePath`. Use User settings for a local host and Remote settings for a remote host.
4. Open the panel and refresh. If a value cannot be read, its card says why:
   - the CLI was not found,
   - it is not signed in,
   - the sign-in has no usage limits (an API key or a third-party provider),
   - or the automatic refresh of Claude was stopped (only when `aiUsagePanel.refreshMode` is `auto`).

   **AI Usage Panel: Open Diagnostics** shows the log.

The extension does not rely on the sign-in of the desktop apps of the services. It uses only the sign-in of the CLI.

## How it gets the usage

The extension runs each CLI as a child process on the same host as the extension. `aiUsagePanel.refreshMode` chooses when:

- **`manual`** (the default): only when you refresh, from the tooltip of the status bar, the panel or **AI Usage Panel: Refresh Usage**. No CLI is started until then. At startup, the values read last are shown. Values read in another window are shown when you switch to the window.
- **`auto`**: also at startup and every `aiUsagePanel.refreshIntervalSeconds` seconds (5 minutes by default).

### Claude Code

- The extension reads the structured output of `/usage` of the Claude Code CLI, with the sign-in you already have. It runs it in the background as `claude -p /usage --output-format stream-json --verbose --no-session-persistence --safe-mode`.
- When the CLI handles `/usage` as a local command, it sends no prompt and does not use your usage limits.
- `--safe-mode` keeps your hooks, MCP servers and plugins from running.
- The extension runs it without a shell, from a folder outside your workspace, and leaves no session behind.
- It works whether you use Claude Code in a terminal or in the panel of the Claude Code extension. Either way, it needs the `claude` command (version 2.1.346 or later) on PATH or in `aiUsagePanel.claude.executablePath`.
- Only a Claude subscription has these limits. Signed out, or with an API key or a cloud provider, the extension shows that instead.
- The extension runs one usage check at a time on the same machine.
- After each run, the extension checks that the CLI reported a local `/usage` command with zero turns and zero cost. If a CLI update causes `/usage` to be treated as a prompt, that run may already have used some of your limits by the time the check runs.
  - If the check cannot confirm local handling, it pauses further automatic Claude refreshes across windows and after VS Code restarts.
  - Run **AI Usage Panel: Refresh Usage** in any window to verify it again. Once verified, every window resumes at its next automatic refresh.

### Codex

- The extension reads the usage from `codex app-server`, the local JSON-RPC server of the Codex CLI, with the sign-in you already have.
- It starts the server in the background. In the `manual` mode, it stops the server after each read. In the `auto` mode, it keeps the server running while VS Code is open.
- Only a ChatGPT sign-in has these limits. Signed out, or signed in with an API key, the extension shows that instead.

### Google Antigravity

This is off by default: the extension does not start `agy` until you turn it on.

**Before you turn it on:**

- **Terms:** it is not clear whether Google allows other apps to read these limits regularly with the Antigravity CLI. Google's published terms allow running the official CLI non-interactively, but an answer in Google's forum says that using `/usage` this way is not supported. Check the [terms](https://antigravity.google/terms) that apply to you, and decide for yourself.
- **MCP servers:** when `agy usage` runs, the CLI also starts the MCP servers set up in Antigravity. The CLI has no way to prevent that for a single run. To prevent it, turn a server off with `agy mcp disable <name>` (this applies to all of Antigravity).

To use it:

1. Install the Antigravity CLI, version 1.6.7 or later ([guide](https://antigravity.google/docs/install?tab=cli)), and run `agy login` to sign in with your Google account.
2. Turn on `aiUsagePanel.antigravity.enabled` in the settings.
3. Refresh.

How it reads the usage:

- The extension uses the official Antigravity CLI with the sign-in you already have. It runs `agy usage --json` in the background, and sends no prompt.
- The extension runs it without a shell, from a folder outside your workspace, and with the automatic update of the CLI turned off for that run.
- Even in the `auto` mode, it is not read automatically within 5 minutes of the last read. Reads that failed and reads in other windows on the same machine count too. A manual refresh always reads.
- After each run, the extension checks that the output is that of the `usage` command, with zero turns and zero tokens. If it cannot confirm that, or the run did not finish (it timed out, or VS Code was closed while it ran), it pauses the automatic refresh of Antigravity in every window until a manual refresh in any window confirms it. A run that ends with an error and prints nothing, as it does offline or when you are signed out, does not pause it.

What it shows:

- The status bar shows the limits of the Gemini models, such as `Antigravity:[ 12% / 34% ]`. The limits of the Claude and GPT models are on rows of their own in the panel and the tooltip.
- A limit that the CLI does not report is shown as `—`. On a plan with only a weekly limit, the 5-hour limit is `—`.
- A Gemini API key has no such limits.

## Limitations

- The structured output of Claude's `/usage` has no published specification. Codex labels the `app-server` command experimental and documents the [`account/rateLimits/read` method and its response](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt).
- The output of `agy usage --json` has no published specification. Antigravity has been tested only on Linux, not on Windows or macOS.
- A CLI update can stop the extension from reading usage. It shows unavailable values as unknown and never guesses them.
- The extension needs the CLIs. Using a service only in its desktop app is not supported, and neither are API keys (they have no such limits).
- The Claude Code CLI must be version 2.1.346 or later, and the Antigravity CLI version 1.6.7 or later.
- On Windows, only `claude.exe`, `codex.exe` and `agy.exe` are supported for now (not script shims such as `claude.cmd` or the npm shim `codex.cmd`).

## Privacy

- The extension itself contacts no external servers and sends no telemetry. It talks only to the CLIs on the extension host.
- It does not read your tokens. The CLIs use their own sign-in.
- The Codex lookup reads the account and usage limits without requesting inference. The Claude lookup runs `/usage` and checks after each run that the CLI handled it locally. The Antigravity lookup runs `agy usage` and checks after each run that it used no turn and no token. Both are described above.
- It uses no unofficial APIs or browser cookies.
- The extension saves how much of each limit is used, when it resets and when it was read. When Antigravity confirms you are signed out, the extension replaces the previous limits with just the signed-out status and the time it was checked. This data is saved in the cache folder (see [Uninstalling](#uninstalling)).
- It stores and logs no prompts, conversations, working directories, account identifiers or tokens.

## Settings

Changes take effect without restarting VS Code.

In a remote window (Remote SSH, WSL or Dev Containers), set them in the **User** tab for every host, or in the **Remote** tab for that host only. The Remote settings take precedence. The `executablePath` settings are shown only in the Remote tab, because the path depends on the host.

| Setting | Default | Description |
| --- | --- | --- |
| `aiUsagePanel.claude.enabled` | `true` | Read and show the usage limits of Claude Code. Turning it off prevents new `claude` processes. It also hides Claude from the panel and status bar. A usage check already running can finish. |
| `aiUsagePanel.claude.executablePath` | (empty) | The absolute path of the Claude Code CLI. Leave empty to find `claude` on PATH (the copy inside the Claude Code extension is not used). Only the user settings are read. A value in workspace settings is ignored. |
| `aiUsagePanel.codex.enabled` | `true` | Read and show the usage limits of Codex. When off, `codex` is not started. Codex is also left out of the panel and the status bar. |
| `aiUsagePanel.codex.executablePath` | (empty) | The absolute path of the Codex CLI. Leave empty to find `codex` on PATH. Only the user settings are read. A value in workspace settings is ignored. |
| `aiUsagePanel.antigravity.enabled` | `false` | Read and show the usage limits of Google Antigravity. When off, `agy` is not started. See [Google Antigravity](#google-antigravity) before you turn it on. A value in workspace settings is ignored. |
| `aiUsagePanel.antigravity.executablePath` | (empty) | The absolute path of the Antigravity CLI. Leave empty to find `agy` on PATH. Only the user settings are read. A value in workspace settings is ignored. |
| `aiUsagePanel.refreshMode` | `manual` | When to read the usage limits of every service: `manual` (only when you refresh) or `auto` (also at startup and at the interval below). A value in workspace settings is ignored. |
| `aiUsagePanel.refreshIntervalSeconds` | `300` | How often to read the usage limits in the `auto` mode, in seconds. The minimum is 60. A smaller value is read as 60. After failures in a row, it tries again after 1 minute, then 2, 4… up to 30 minutes, instead of the interval. If a Claude read cannot be confirmed to be handled locally, Claude is not read automatically again until a manual refresh. Antigravity waits at least 5 minutes, whatever this says. |
| `aiUsagePanel.staleAfterMinutes` | `15` | After how many minutes the values read last are shown as stale. |
| `aiUsagePanel.percentDisplay` | `used` | What the percentages show: `used` (how much is used, such as `22% used`) or `remaining` (how much is left, such as `78% left`). The colour of the bars is the same either way. |
| `aiUsagePanel.statusBar.enabled` | `true` | Show the limits in the status bar. |

## Commands

- **AI Usage Panel: Refresh Usage** (`aiUsagePanel.refresh`): refreshes all enabled providers.
  - The refresh button in a card refreshes that provider only.
  - In the `auto` mode, a refresh of Claude or Antigravity that is confirmed to have used none of the limits resumes its automatic refreshes if they were paused.
  - While a refresh runs, running it again waits for that one instead of starting another.
- **AI Usage Panel: Open Panel** (`aiUsagePanel.openPanel`): opens the panel.
- **AI Usage Panel: Open Diagnostics** (`aiUsagePanel.openDiagnostics`): opens the "AI Usage Panel" channel in the Output panel.
  - It records when each read starts and ends, its result and errors.
  - It also records each CLI's version, executable source (user setting or PATH), and redacted path.
  - The log never has prompts, conversations, working directories, e-mail addresses, account or session IDs, tokens or the raw output of the CLIs.

## Uninstalling

Uninstall the extension from the Extensions view. The extension never changes the settings of the CLIs (such as `~/.claude/settings.json`), so there is nothing to restore.

To remove what it saved, delete its cache folder on the host where the extension ran. Use that host's operating system when choosing the path below.

- Windows: `%LOCALAPPDATA%\AIUsagePanel`
- macOS: `~/Library/Caches/AIUsagePanel`
- Linux: `~/.local/state/ai-usage-panel` (`$XDG_STATE_HOME/ai-usage-panel` when `XDG_STATE_HOME` is set)

The folder holds the last usage values of each service, the locks that let one window read at a time, the mark of a paused Claude or Antigravity refresh, and when Antigravity was last read. The extension also runs the CLIs in its folder of the VS Code storage (`globalStorage/playree.ai-usage-panel`), where it saves nothing. When that folder is inside an open workspace folder, it uses a new `ai-usage-panel-*` folder in the temporary folder of the OS instead, and deletes it when the CLI ends.

## License

[MIT](LICENSE)
