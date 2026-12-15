# AI Usage Panel

[English](README.md)

Claude Code と Codex の利用枠（5 時間枠・週間枠）の残量とリセットまでの時間を、VS Code のステータスバーとサイドバーのパネルに表示する拡張機能です。

> **状態:** 開発中です。まだ公開していません。

## 表示する内容

- **ステータスバー:** サービスごとの 5 時間枠と週間枠の残量を `Claude:[ 78% / 42% ] Codex:[ 64% / 85% ]` のように表示します。
  - 不明な値と、リセット時刻を過ぎてまだ取得し直していない値は `—` と表示します。
  - 取得から 15 分（`aiUsagePanel.staleAfterMinutes`）を過ぎた値は、先頭に `~` を付けます。
  - ツールチップには、各枠のリセット日時と残り時間を表示します。取得した時刻とエラーも表示します。
  - クリックするとパネルを開きます。
- **パネル**（Activity Bar の AI Usage Panel）: Claude と Codex のカードを表示します。
  - 各カードには、5 時間枠と週間枠の残量とバーを表示します。リセットまでの時間（リセット日時はツールチップ）と最終取得の時刻も表示します。
  - バーは残量が 50% 以上で緑、20% 以上で黄、20% 未満で赤になります。
  - モデルごとの週間枠などのその他の枠は、別の行に表示します。主な枠と合算はしません。
  - パネルの表示中は、利用状況を取得し直さずに、手元で 1 秒ごとに時間を更新します。
  - 次の状態は、色だけでなく文字で区別して表示します: CLI を利用できない（未導入など）・未ログイン・利用枠のないログイン・エラー・Claude の自動更新の停止。カードごとにすべきことを、インストール手順・パスの設定・更新・ログのボタンとともに案内します。
  - タイトルバーに更新と設定のボタンがあります。

## 利用枠の取得方法

### Claude Code

- Claude Code CLI の `/usage` の構造化された出力から、ログイン済みの認証のまま取得します。拡張がバックグラウンドで `claude -p /usage --output-format stream-json --verbose --no-session-persistence --safe-mode` を実行します。
- `/usage` は CLI の中で処理され、プロンプトは送りません。
- 拡張は shell を介さず、ワークスペースの外のフォルダーから実行し、セッションを残しません。
- Claude Code をターミナルで使っていても、Claude Code 拡張のパネルで使っていても取得できます。どちらの場合も、`claude` コマンド（バージョン 2.1.346 以降）が PATH か `aiUsagePanel.claude.executablePath` に必要です。
- 利用枠があるのは Claude のサブスクリプションだけです。未ログインや、API キー・クラウドプロバイダーを使っているときは、その旨を表示します。
- 同じマシンでの読み取りは一度に 1 回です。
- 拡張は実行のたびに、`/usage` が CLI の中で処理されたこと（ターン数とコストが 0）を確かめます。
  - 確かめられないときは、すべてのウィンドウで Claude の自動更新を止めます。VS Code を再起動しても止めたままにします。
  - いずれかのウィンドウで **AI Usage Panel: 利用状況を更新** を実行すると再検査します。確認できたら、すべてのウィンドウが次の自動更新から再開します。
- Windows では、今のところ `claude.exe` だけに対応しています（`claude.cmd` などのスクリプトの shim には対応していません）。

### Codex

- Codex CLI のローカルの JSON-RPC サーバー `codex app-server` から、ログイン済みの認証のまま取得します。
- 拡張がバックグラウンドで起動し、VS Code を開いている間は動かしたままにします。
- 利用枠があるのは ChatGPT でのログインだけです。未ログインや API キーでのログインのときは、その旨を表示します。
- Windows では、今のところ `codex.exe` だけに対応しています（npm の shim の `codex.cmd` には対応していません）。

### しないこと

AI へのプロンプトの送信、非公開 API・Cookie・外部サーバーの利用はしません。認証トークンを読まず、プロンプト・会話・アカウント識別子を保存しません。

## はじめに

1. 使っているサービスの CLI をインストールし、ターミナルでログインします。
   - **Claude Code:** Claude Code CLI をインストールし（[セットアップ手順](https://code.claude.com/docs/en/setup)）、`claude` を起動して Claude のアカウントでログインします。VS Code の Claude Code 拡張だけでは取得できません（拡張は `claude` コマンドを使います）。
   - **Codex:** Codex CLI をインストールし（[手順](https://learn.chatgpt.com/docs/codex/cli)）、`codex login` を実行して ChatGPT でログインします。
2. CLI が PATH にないときは、`aiUsagePanel.claude.executablePath` か `aiUsagePanel.codex.executablePath`（ユーザー設定）に絶対パスを設定します。
3. パネルを開きます。値を取得できないときは、その理由をカードに表示します。
   - CLI が見つからない
   - ログインしていない
   - 利用枠のないログイン（API キーやサードパーティのプロバイダ）
   - Claude の自動更新の停止

   **AI Usage Panel: 診断ログを開く** でログを確認できます。

Claude や ChatGPT のデスクトップアプリのログインは使いません。CLI のログインだけを使います。

## 設定

変更は VS Code を再起動せずに反映します。

| 設定 | 既定値 | 説明 |
| --- | --- | --- |
| `aiUsagePanel.claude.enabled` | `true` | Claude Code の利用枠を読み取って表示します。オフにすると `claude` の新規起動を止めます。パネルとステータスバーからも Claude を隠します。実行中の利用枠の確認は完了まで続けます。 |
| `aiUsagePanel.claude.executablePath` | （空） | Claude Code CLI の絶対パス。空のときは PATH から `claude` を探します（Claude Code 拡張に同梱の `claude` は使いません）。ユーザー設定の値だけを使います。ワークスペースの設定の値は無視します。 |
| `aiUsagePanel.codex.enabled` | `true` | Codex の利用枠を読み取って表示します。オフのときは `codex` を起動しません。パネルとステータスバーにも Codex を表示しません。 |
| `aiUsagePanel.codex.executablePath` | （空） | Codex CLI の絶対パス。空のときは PATH から `codex` を探します。ユーザー設定の値だけを使います。ワークスペースの設定の値は無視します。 |
| `aiUsagePanel.refreshIntervalSeconds` | `300` | Claude と Codex の利用枠を読み取る間隔（秒）。最小は 60 で、小さい値は 60 として扱います。失敗したときは、次の読み取りまでの間隔を最大 30 分まで延ばします。 |
| `aiUsagePanel.staleAfterMinutes` | `15` | 最後に読み取った値を古い値として表示するまでの時間（分）。 |
| `aiUsagePanel.statusBar.enabled` | `true` | ステータスバーに残量を表示します。 |

## コマンド

- **AI Usage Panel: 利用状況を更新**（`aiUsagePanel.refresh`）: 有効なプロバイダをすべて更新します。
  - カード内の更新ボタンは、そのカードのプロバイダだけを更新します。
  - Claude のコマンドが CLI の中で処理されたと確認できたら、自動更新も再開します。
  - 更新中にもう一度実行した場合は、実行中の更新の終わりを待ちます。
- **AI Usage Panel: パネルを開く**（`aiUsagePanel.openPanel`）: パネルを開きます。
- **AI Usage Panel: 診断ログを開く**（`aiUsagePanel.openDiagnostics`）: 出力パネルの「AI Usage Panel」チャネルを開きます。
  - 読み取りの開始と終了・結果・エラーを記録します。
  - 各 CLI のバージョン・実行ファイルの探索元（ユーザー設定または PATH）・伏せ字にした実行パスも記録します。
  - プロンプト・会話・作業ディレクトリ・メールアドレス・アカウント ID・セッション ID・トークン・CLI の生の出力は記録しません。

## ライセンス

[MIT](LICENSE)
