# Changelog

## Unreleased

- First development version: the project setup, without features yet.
- Codex: reads the 5-hour and weekly limits from `codex app-server` at startup, every `aiUsagePanel.refreshIntervalSeconds` (default 300) and with the command **AI Usage Panel: Refresh Usage**, and saves them to the cache. Signed out, signed in with an API key and a missing Codex CLI are told apart. The values are not shown in the status bar or the panel yet.
- Codex keeps additional limit buckets separate, applies updates in the order they arrive, and waits for the App Server to stop during extension shutdown. It uses a temporary directory when VS Code storage is inside a workspace.
- Settings `aiUsagePanel.refreshIntervalSeconds` and `aiUsagePanel.codex.executablePath`.
