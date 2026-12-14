# Changelog

## Unreleased

- First development version: the project setup, without features yet.
- Codex: reads the 5-hour and weekly limits from `codex app-server` at startup, every `aiUsagePanel.refreshIntervalSeconds` (default 300) and with the command **AI Usage Panel: Refresh Usage**, and saves them to the cache. Signed out, signed in with an API key and a missing Codex CLI are told apart. The values are not shown in the status bar or the panel yet.
- Codex keeps additional limit buckets separate, applies updates in the order they arrive, and waits for the App Server to stop during extension shutdown. It uses a temporary directory when VS Code storage is inside a workspace.
- Claude: reads the 5-hour and weekly limits from the structured output of `claude -p /usage` (no prompt is sent) at startup, at the same interval and with the same command, and saves them to the cache. The CLI must be 2.1.346 or later. If a run is not confirmed to be handled locally, the automatic refresh of Claude stops until the next manual refresh, also across restarts. Signed out, an API key or a cloud provider, and a missing Claude Code CLI are told apart. Replaces the planned status line setup, so `~/.claude/settings.json` is never changed.
- Claude usage checks run one at a time per machine. An unverified check keeps automatic refresh paused across window reloads. A missing usage report triggers an authentication status check to distinguish signing out from a failed read.
- Settings `aiUsagePanel.refreshIntervalSeconds`, `aiUsagePanel.claude.executablePath` and `aiUsagePanel.codex.executablePath`.
