# AI Usage Panel

[English](README.md)

Claude Code と Codex の利用枠（5 時間枠・週間枠）の残量とリセットまでの時間を、VS Code のステータスバーとサイドバーのパネルに表示する拡張機能です。

> **状態:** 開発中です。まだ公開していません。

## 利用枠の取得方法

- **Claude Code:** Claude Code CLI の `/usage` の構造化された出力から、ログイン済みの認証のまま取得します。拡張がバックグラウンドで `claude -p /usage --output-format stream-json --verbose --no-session-persistence --safe-mode` を実行します。`/usage` は CLI の中で処理され、プロンプトは送りません。拡張は shell を介さず、ワークスペースの外のフォルダーから実行し、セッションを残しません。Claude Code をターミナルで使っていても Claude Code 拡張のパネルで使っていても取得できますが、`claude` コマンド（バージョン 2.1.346 以降）が PATH か `aiUsagePanel.claude.executablePath` に必要です。利用枠があるのは Claude のサブスクリプションだけで、未ログインや API キー・クラウドプロバイダーを使っているときはその旨を表示します。
  - 同じマシンでの読み取りは一度に 1 回です。拡張は実行のたびに、`/usage` が CLI の中で処理されたこと（ターン数とコストが 0）を確かめます。確かめられないときはすべてのウィンドウで Claude の自動更新を止め、VS Code を再起動しても止めたままにします。いずれかのウィンドウで **AI Usage Panel: 利用状況を更新** を実行すると再検査し、確認できたらすべてのウィンドウが次の自動更新から再開します。
  - Windows では、今のところ `claude.exe` だけに対応しています（`claude.cmd` などのスクリプトの shim には対応していません）。
- **Codex:** Codex CLI のローカルの JSON-RPC サーバー `codex app-server` から、ログイン済みの認証のまま取得します。拡張がバックグラウンドで起動し、VS Code を開いている間は動かしたままにします。利用枠があるのは ChatGPT でのログインだけで、未ログインや API キーでのログインのときはその旨を表示します。Windows では、今のところ `codex.exe` だけに対応しています（npm の shim の `codex.cmd` には対応していません）。

AI へのプロンプトの送信、非公開 API・Cookie・外部サーバーの利用はしません。認証トークンを読まず、プロンプト・会話・アカウント識別子を保存しません。

## 設定

| 設定 | 既定値 | 説明 |
| --- | --- | --- |
| `aiUsagePanel.refreshIntervalSeconds` | `300` | 利用枠を読み取る間隔（秒、60 以上）。失敗したときは、次の読み取りまでの間隔を最大 30 分まで延ばします。 |
| `aiUsagePanel.claude.executablePath` | （空） | Claude Code CLI の絶対パス。空のときは PATH から `claude` を探します（Claude Code 拡張に同梱の `claude` は使いません）。ユーザー設定の値だけを使い、ワークスペースの設定の値は無視します。 |
| `aiUsagePanel.codex.executablePath` | （空） | Codex CLI の絶対パス。空のときは PATH から `codex` を探します。ユーザー設定の値だけを使い、ワークスペースの設定の値は無視します。 |

## コマンド

- **AI Usage Panel: 利用状況を更新**（`aiUsagePanel.refresh`）: 利用枠を今すぐ読み取ります。Claude のコマンドが CLI の中で処理されたと確認できたら、自動更新も再開します。

## ライセンス

[MIT](LICENSE)
