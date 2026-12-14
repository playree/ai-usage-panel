# AI Usage Panel

[日本語](README.ja.md)

A VS Code extension that shows the remaining usage limits of Claude Code and Codex (the 5-hour and the weekly windows) and the time until they reset, in the status bar and in a panel of the sidebar.

> **Status:** under development. Nothing is published yet.

## How it gets the usage

- **Claude Code:** from the `rate_limits` that Claude Code passes to its [status line](https://code.claude.com/docs/en/statusline) command. You choose to set it up with a command of the extension, and it keeps your current status line.
- **Codex:** from `codex app-server`, the local JSON-RPC server of the Codex CLI, with the sign-in you already have.

The extension sends no prompts to the AI and uses no unofficial APIs, cookies or external servers. It does not read your tokens, and it stores no prompts, conversations or account identifiers.

## License

[MIT](LICENSE)
