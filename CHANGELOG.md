# Changelog

## Unreleased

- **The usage is now read only when you refresh it.** Until now it was read at startup and every 5 minutes. After updating, no CLI is started until you refresh, and the values read last are shown. To go back to automatic refreshes, set the new setting `aiUsagePanel.refreshMode` to `auto` (the default is `manual`). It applies to every service. Workspace settings cannot enable automatic refreshes.
- Google Antigravity: shows the 5-hour and weekly limits of the Gemini models, and those of the Claude and GPT models on rows of their own, read with `agy usage --json` of the official CLI (1.6.7 or later). It is off by default. Before you turn on `aiUsagePanel.antigravity.enabled`, read the README: it is not clear whether Google allows other apps to read these limits regularly, and the CLI also starts the MCP servers set up in Antigravity. It is never read automatically more than once every 5 minutes on a machine. The extension records a pending check before running the usage command and clears cached limits across windows when it confirms you are signed out. Tested only on Linux. `aiUsagePanel.antigravity.executablePath` sets the path of the CLI.
- The tooltip of the status bar has a link to refresh. In the manual mode, the status bar shows a spinning icon while a refresh runs.
- In the manual mode, `codex app-server` is stopped after each read instead of being kept running. The panel offers a refresh while nothing has been read yet.
- A card whose CLI cannot be used also has a refresh button, to try again after changing a setting.
- Windows: a refresh of Claude no longer fails with `EPERM` when another window finishes reading at that moment, and when another window is still reading after the whole wait, the error says so.
- When a CLI is not found on PATH, the message also tells you to quit VS Code completely and start it again if you have just installed the CLI: a running VS Code does not see the updated PATH.

## 0.1.1

- The percentages show how much of each limit is used by default, such as `Claude:[ 22% / 58% ]` and `22% used`, and the bars of the panel grow with it. The colour of the bars is unchanged. Set `aiUsagePanel.percentDisplay` to `remaining` to show how much is left, as before.
- The log in the output channel shows the percentage used.
- The percentage left is rounded as in 0.1.0. The percentage used is 100 minus that value, so the two add up to 100 and the bar colour agrees with the displayed percentage. For example, 44.5% used is shown as 44% used or 56% left.

## 0.1.0

The first release.

- Shows the 5-hour and weekly usage limits left of Claude Code and Codex, and the time until they reset.
- Status bar: the limits left of each service, such as `Claude:[ 78% / 42% ] Codex:[ 64% / 85% ]` (`—` when unknown, `~` when older than `aiUsagePanel.staleAfterMinutes`, 15 minutes by default), with the reset dates, the time left and any error in its tooltip. Click it to open the panel.
- Panel (AI Usage Panel in the Activity Bar): a card for each service with the limit left, a bar (green with 50% or more left, yellow with 20% or more, red below 20%), the time until the reset (updated every second while shown, without reading again) and when the values were read. Other limits, such as the weekly limit of one model, get rows of their own and are never added to the main ones.
- Claude: reads the limits from the structured output of `claude -p /usage` (Claude Code CLI 2.1.346 or later). The CLI sends no prompt when it handles `/usage` as a local command. It runs without a shell, from a folder outside the workspace, with `--no-session-persistence --safe-mode`, one check at a time per machine. If a run is not confirmed to be handled locally (no turn and no cost), the automatic refresh of Claude stops, also across windows and restarts, until a manual refresh verifies it again. `~/.claude/settings.json` is never changed.
- Codex: reads the limits from `codex app-server` (`account/rateLimits/read`), started in the background while VS Code is open.
- Reads at startup, every `aiUsagePanel.refreshIntervalSeconds` (300 by default, at least 60; after failures in a row, 1, 2, 4… minutes up to 30) and with **AI Usage Panel: Refresh Usage**. The last values are kept in a cache folder on the machine and shared between windows.
- Missing CLIs, sign-outs, sign-ins without these limits (an API key or a cloud provider), an old Claude Code CLI, errors and a paused Claude refresh are told apart in words, with the command to run and buttons for the installation guide, the path setting, a refresh and the log. A welcome message is shown while no CLI can be used.
- Settings `aiUsagePanel.claude.enabled`, `aiUsagePanel.codex.enabled`, `aiUsagePanel.claude.executablePath`, `aiUsagePanel.codex.executablePath` (user settings only), `aiUsagePanel.refreshIntervalSeconds`, `aiUsagePanel.staleAfterMinutes` and `aiUsagePanel.statusBar.enabled`, applied without a restart.
- Commands **AI Usage Panel: Refresh Usage**, **AI Usage Panel: Open Panel** and **AI Usage Panel: Open Diagnostics** (a log of each read, its result and the version and redacted path of each CLI, without prompts, account identifiers or tokens).
- English and Japanese.
