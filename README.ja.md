# AI Usage Panel

[English](README.md)

Claude Code と Codex の利用枠（5 時間枠・週間枠）の残量とリセットまでの時間を、VS Code のステータスバーとサイドバーのパネルに表示する拡張機能です。

> **状態:** 開発中です。まだ公開していません。

## 利用枠の取得方法

- **Claude Code:** Claude Code が [ステータスライン](https://code.claude.com/docs/ja/statusline) のコマンドに渡す `rate_limits` から取得します。設定は拡張のコマンドで利用者が選んで行い、今のステータスラインの表示は残します。
- **Codex:** Codex CLI のローカルの JSON-RPC サーバー `codex app-server` から、ログイン済みの認証のまま取得します。

AI へのプロンプトの送信、非公開 API・Cookie・外部サーバーの利用はしません。認証トークンを読まず、プロンプト・会話・アカウント識別子を保存しません。

## ライセンス

[MIT](LICENSE)
