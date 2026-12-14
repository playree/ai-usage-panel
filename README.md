# AI Usage Panel

[日本語](README.ja.md)

A VS Code extension that shows the remaining usage limits of Claude Code and Codex (the 5-hour and the weekly windows) and the time until they reset, in the status bar and in a panel of the sidebar.

> **Status:** under development. Nothing is published yet.

## How it gets the usage

- **Claude Code:** from the `rate_limits` that Claude Code passes to its [status line](https://code.claude.com/docs/en/statusline) command. You choose to set it up with a command of the extension, and it keeps your current status line.
- **Codex:** from `codex app-server`, the local JSON-RPC server of the Codex CLI, with the sign-in you already have. The extension starts it in the background and keeps it running while VS Code is open. Only a ChatGPT sign-in has these limits: signed out, or signed in with an API key, the extension shows that instead. On Windows, only `codex.exe` is supported for now (not the npm shim `codex.cmd`).

The extension sends no prompts to the AI and uses no unofficial APIs, cookies or external servers. It does not read your tokens, and it stores no prompts, conversations or account identifiers.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `aiUsagePanel.refreshIntervalSeconds` | `300` | How often to read the usage limits, in seconds (at least 60). After a failure, the next read waits longer each time, up to 30 minutes. |
| `aiUsagePanel.codex.executablePath` | (empty) | The absolute path of the Codex CLI. Leave empty to find `codex` on PATH. Only the user settings are read: a value in workspace settings is ignored. |

## Commands

- **AI Usage Panel: Refresh Usage** (`aiUsagePanel.refresh`): reads the usage limits now.

## License

[MIT](LICENSE)
