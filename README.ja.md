# AI Usage Panel

[English](README.md)

Claude Code と Codex の利用枠（5 時間枠・週間枠）の残量とリセットまでの時間を、VS Code のステータスバーとサイドバーのパネルに表示する拡張機能です。

> **状態:** 開発中です。まだ公開していません。

## 利用枠の取得方法

- **Claude Code:** Claude Code が [ステータスライン](https://code.claude.com/docs/ja/statusline) のコマンドに渡す `rate_limits` から取得します。設定は拡張のコマンドで利用者が選んで行い、今のステータスラインの表示は残します。
- **Codex:** Codex CLI のローカルの JSON-RPC サーバー `codex app-server` から、ログイン済みの認証のまま取得します。拡張がバックグラウンドで起動し、VS Code を開いている間は動かしたままにします。利用枠があるのは ChatGPT でのログインだけで、未ログインや API キーでのログインのときはその旨を表示します。Windows では、今のところ `codex.exe` だけに対応しています（npm の shim の `codex.cmd` には対応していません）。

AI へのプロンプトの送信、非公開 API・Cookie・外部サーバーの利用はしません。認証トークンを読まず、プロンプト・会話・アカウント識別子を保存しません。

## 設定

| 設定 | 既定値 | 説明 |
| --- | --- | --- |
| `aiUsagePanel.refreshIntervalSeconds` | `300` | 利用枠を読み取る間隔（秒、60 以上）。失敗したときは、次の読み取りまでの間隔を最大 30 分まで延ばします。 |
| `aiUsagePanel.codex.executablePath` | （空） | Codex CLI の絶対パス。空のときは PATH から `codex` を探します。ユーザー設定の値だけを使い、ワークスペースの設定の値は無視します。 |

## コマンド

- **AI Usage Panel: 利用状況を更新**（`aiUsagePanel.refresh`）: 利用枠を今すぐ読み取ります。

## ライセンス

[MIT](LICENSE)
