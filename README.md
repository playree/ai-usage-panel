# AI Usage Panel

[日本語](README.ja.md)

A VS Code extension that shows the remaining usage limits of Claude Code and Codex (the 5-hour and the weekly windows) and the time until they reset, in the status bar and in a panel of the sidebar.

> **Status:** under development. Nothing is published yet.

## How it gets the usage

- **Claude Code:** from the structured output of `/usage` of the Claude Code CLI, which the extension runs in the background as `claude -p /usage --output-format stream-json --verbose --no-session-persistence --safe-mode`, with the sign-in you already have. `/usage` is handled by the CLI itself and sends no prompt. The extension runs it without a shell, from a folder outside your workspace, and leaves no session behind. It works whether you use Claude Code in a terminal or in the panel of the Claude Code extension, but it needs the `claude` command (version 2.1.346 or later) on PATH or in `aiUsagePanel.claude.executablePath`. Only a Claude subscription has these limits: signed out, or with an API key or a cloud provider, the extension shows that instead.
  - The extension runs one usage check at a time on the same machine. After each run, it checks that `/usage` was handled locally (no turn and no cost). If it cannot confirm this, it pauses automatic Claude refreshes across windows and after VS Code restarts. Run **AI Usage Panel: Refresh Usage** in any window to verify it again; once verified, every window resumes at its next automatic refresh.
  - On Windows, only `claude.exe` is supported for now (not a script shim such as `claude.cmd`).
- **Codex:** from `codex app-server`, the local JSON-RPC server of the Codex CLI, with the sign-in you already have. The extension starts it in the background and keeps it running while VS Code is open. Only a ChatGPT sign-in has these limits: signed out, or signed in with an API key, the extension shows that instead. On Windows, only `codex.exe` is supported for now (not the npm shim `codex.cmd`).

The extension sends no prompts to the AI and uses no unofficial APIs, cookies or external servers. It does not read your tokens, and it stores no prompts, conversations or account identifiers.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `aiUsagePanel.refreshIntervalSeconds` | `300` | How often to read the usage limits, in seconds (at least 60). After a failure, the next read waits longer each time, up to 30 minutes. |
| `aiUsagePanel.claude.executablePath` | (empty) | The absolute path of the Claude Code CLI. Leave empty to find `claude` on PATH (the copy inside the Claude Code extension is not used). Only the user settings are read: a value in workspace settings is ignored. |
| `aiUsagePanel.codex.executablePath` | (empty) | The absolute path of the Codex CLI. Leave empty to find `codex` on PATH. Only the user settings are read: a value in workspace settings is ignored. |

## Commands

- **AI Usage Panel: Refresh Usage** (`aiUsagePanel.refresh`): reads the usage limits now. It also resumes automatic Claude refreshes once it verifies that the command ran locally.

## License

[MIT](LICENSE)
