# AI Usage Panel

[English](README.md)

Claude Code と Codex の利用枠（5 時間枠・週間枠）の使用量とリセットまでの時間を、VS Code のステータスバーとサイドバーのパネルに表示する拡張機能です。設定でオンにすると、[Google Antigravity](#google-antigravity) の利用枠も表示します。

![サイドバーの AI Usage Panel とステータスバーの使用量](images/screenshot.ja.png)

## 表示する内容

- **ステータスバー:** サービスごとの 5 時間枠と週間枠の使用量を `Claude:[ 22% / 58% ] Codex:[ 36% / 15% ]` のように表示します。
  - `aiUsagePanel.percentDisplay` を `remaining` にすると、ステータスバーとパネルで残量を表示します。
  - 不明な値と、リセット時刻を過ぎてまだ取得し直していない値は `—` と表示します。
  - 取得から 15 分（`aiUsagePanel.staleAfterMinutes`）を過ぎた値は、先頭に `~` を付けます。
  - ツールチップには、各枠のリセット日時と残り時間を表示します。取得した時刻とエラーも表示します。
  - ツールチップのリンクから、有効なサービスをすべて更新できます。
  - クリックするとパネルを開きます。
- **パネル**（Activity Bar の AI Usage Panel）: 有効なサービスのカードを表示します（既定は Claude と Codex）。
  - 各カードには、5 時間枠と週間枠の使用量（`使用 22%` など）とバーを表示します。リセットまでの時間（リセット日時はツールチップ）と最終取得の時刻も表示します。
  - バーは表示するパーセントの分だけ伸びます。表示上の使用量が 50% までは緑、80% までは黄、80% を超えると赤になります（残量 50% 以上・20% 以上・20% 未満）。
  - モデルごとの週間枠や、Antigravity の Claude / GPT の枠などのその他の枠は、別の行に表示します。主な枠と合算はしません。
  - パネルの表示中は、利用状況を取得し直さずに、手元で 1 秒ごとに時間を更新します。
  - 次の状態は、色だけでなく文字で区別して表示します: CLI を利用できない（未導入など）・未ログイン・利用枠のないログイン・エラー・自動更新の停止。カードごとにすべきことを、インストール手順・パスの設定・更新・ログのボタンとともに案内します。
  - タイトルバーに更新と設定のボタンがあります。

## はじめに

どちらか一方以上のサービスの CLI と、利用枠のあるプランでのログインが必要です。Claude Code は Claude のサブスクリプション（Pro・Max など）、Codex は Codex を含む ChatGPT のプランです。Google Antigravity を使うときは、[Google Antigravity](#google-antigravity) も参照してください。

CLI のインストールとログインは、AI Usage Panel が動作するホストで行います。Remote SSH・WSL・Dev Containers では、リモート側に拡張がインストールされていれば、VS Code はそちらでの実行を優先します。

1. [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=playree.ai-usage-panel) から **AI Usage Panel** をインストールします（VS Code の拡張機能ビューで検索してもインストールできます）。
2. 使っているサービスの CLI をインストールし、ターミナルでログインします。
   - **Claude Code:** Claude Code CLI をインストールし（[セットアップ手順](https://code.claude.com/docs/en/setup)）、`claude` を起動して Claude のアカウントでログインします。VS Code の Claude Code 拡張だけでは取得できません（拡張は `claude` コマンドを使います）。
   - **Codex:** Codex CLI をインストールし（[手順](https://learn.chatgpt.com/docs/codex/cli)）、`codex login` を実行して ChatGPT でログインします。

   CLI のインストール中に VS Code を開いていたときは、VS Code を完全に終了してから起動し直します。起動中の VS Code には、更新された PATH が反映されません。
3. 拡張が動作するホストの PATH に CLI がないときは、`aiUsagePanel.claude.executablePath` か `aiUsagePanel.codex.executablePath` に絶対パスを設定します。ローカル側で動作する場合はユーザー設定、リモート側で動作する場合はリモート設定を使います。
4. パネルを開いて更新します。値を取得できないときは、その理由をカードに表示します。
   - CLI が見つからない
   - ログインしていない
   - 利用枠のないログイン（API キーやサードパーティのプロバイダ）
   - Claude の自動更新の停止（`aiUsagePanel.refreshMode` が `auto` のときだけ）

   **AI Usage Panel: 診断ログを開く** でログを確認できます。

各サービスのデスクトップアプリのログインは使いません。CLI のログインだけを使います。

## 利用枠の取得方法

拡張は、各サービスの CLI を自身と同じホストで子プロセスとして実行します。取得するタイミングは `aiUsagePanel.refreshMode` で選びます。

- **`manual`**（既定）: 更新の操作をしたときだけ取得します。ステータスバーのツールチップ・パネル・**AI Usage Panel: 利用状況を更新** から更新できます。それまでは CLI を起動しません。起動時は前回の値を表示します。別のウィンドウで取得した値は、ウィンドウを切り替えたときに反映します。
- **`auto`**: 更新の操作をしたときに加えて、起動時と `aiUsagePanel.refreshIntervalSeconds` 秒ごと（既定は 5 分）に取得します。

### Claude Code

- Claude Code CLI の `/usage` の構造化された出力から、ログイン済みの認証のまま取得します。拡張がバックグラウンドで `claude -p /usage --output-format stream-json --verbose --no-session-persistence --safe-mode` を実行します。
- CLI が `/usage` をローカルコマンドとして処理する場合は、プロンプトを送らず、利用枠を消費しません。
- `--safe-mode` により、ユーザーのフック・MCP サーバー・プラグインは動きません。
- 拡張は shell を介さず、ワークスペースの外のフォルダーから実行し、セッションを残しません。
- Claude Code をターミナルで使っていても、Claude Code 拡張のパネルで使っていても取得できます。どちらの場合も、`claude` コマンド（バージョン 2.1.346 以降）が PATH か `aiUsagePanel.claude.executablePath` に必要です。
- 利用枠があるのは Claude のサブスクリプションだけです。未ログインや、API キー・クラウドプロバイダーを使っているときは、その旨を表示します。
- 同じマシンでの読み取りは一度に 1 回です。
- 拡張は実行後に、CLI が `/usage` をローカルコマンドとして処理し、ターン数とコストがともに 0 だったことを出力から確かめます。CLI の更新で `/usage` がプロンプトとして扱われると、確認の時点ですでに利用枠を消費している場合があります。
  - ローカルでの処理を確認できなければ、その後の Claude の自動更新をすべてのウィンドウで止めます。VS Code を再起動しても停止は続きます。
  - いずれかのウィンドウで **AI Usage Panel: 利用状況を更新** を実行すると再検査します。確認できたら、すべてのウィンドウが次の自動更新から再開します。

### Codex

- Codex CLI のローカルの JSON-RPC サーバー `codex app-server` から、ログイン済みの認証のまま取得します。
- 拡張がバックグラウンドで起動します。`manual` のときは、取得するたびに終了させます。`auto` のときは、VS Code を開いている間は動かしたままにします。
- 利用枠があるのは ChatGPT でのログインだけです。未ログインや API キーでのログインのときは、その旨を表示します。

### Google Antigravity

既定ではオフです。オンにするまで、拡張は `agy` を起動しません。

**オンにする前に確認してください。**

- **規約:** 他のアプリが Antigravity CLI を使って利用枠を定期的に読み取ることを、Google が認めているかは明確ではありません。Google が公開している規約は公式 CLI の非対話の実行を認めていますが、Google のフォーラムには `/usage` の利用はサポート対象外という回答もあります。自分に適用される[規約](https://antigravity.google/terms)を確認し、自分の判断でオンにしてください。
- **MCP サーバー:** `agy usage` を実行すると、CLI は Antigravity に設定した MCP サーバーも起動します。CLI には、これを 1 回の実行だけ止める方法がありません。止めたいときは、`agy mcp disable <名前>` でそのサーバーを無効にします（Antigravity 全体に効きます）。

使い方:

1. Antigravity CLI（バージョン 1.6.7 以降）をインストールし（[手順](https://antigravity.google/docs/install?tab=cli)）、`agy login` を実行して Google アカウントでログインします。
2. 設定で `aiUsagePanel.antigravity.enabled` をオンにします。
3. 更新します。

取得方法:

- 公式の Antigravity CLI から、ログイン済みの認証のまま取得します。拡張がバックグラウンドで `agy usage --json` を実行します。プロンプトは送りません。
- 拡張は shell を介さず、ワークスペースの外のフォルダーから実行します。この実行では CLI の自動更新を止めます。
- `auto` のときも、最後の取得から 5 分以内には自動で取得しません。失敗した取得と、同じマシンの別のウィンドウでの取得も数えます。手動での更新は、いつでも取得します。
- 拡張は実行後に、`usage` コマンドの結果であり、ターン数とトークン数がともに 0 だったことを出力から確かめます。確認できないときや、実行が終わらなかったとき（タイムアウトや、実行中に VS Code を閉じた場合）は、いずれかのウィンドウで手動で更新して確認できるまで、すべてのウィンドウで Antigravity の自動更新を止めます。オフラインや未ログインのときのように、何も出力せずにエラーで終わった場合は止めません。

表示:

- ステータスバーには、Gemini のモデルの枠を `Antigravity:[ 12% / 34% ]` のように表示します。Claude / GPT のモデルの枠は、パネルとツールチップの別の行に表示します。
- CLI が返さない枠は `—` と表示します。週間枠だけのプランでは、5 時間枠が `—` になります。
- Gemini API キーには、この利用枠がありません。

## 制約

- Claude の `/usage` の構造化出力には公開仕様がありません。Codex は `app-server` コマンドを experimental と表示しており、[`account/rateLimits/read` メソッドとその応答形式](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt)は公式ドキュメントに掲載されています。
- `agy usage --json` の出力の形には公開仕様がありません。Antigravity は Linux だけで動作を確認しています。Windows と macOS では未確認です。
- CLI の更新で利用枠を取得できなくなることがあります。分からない値は推測せず、不明と表示します。
- CLI が必要です。各サービスをデスクトップアプリだけで使う場合と、API キーでの利用（この利用枠がありません）には対応していません。
- Claude Code CLI はバージョン 2.1.346 以降、Antigravity CLI はバージョン 1.6.7 以降が必要です。
- Windows では、今のところ `claude.exe`・`codex.exe`・`agy.exe` だけに対応しています（`claude.cmd` などのスクリプトの shim や、npm の shim の `codex.cmd` には対応していません）。

## プライバシー

- 拡張自体は外部サーバーに接続せず、テレメトリーも送信しません。やり取りするのは、拡張と同じホストで動作する CLI だけです。
- 認証トークンを読みません。CLI が自身のログインを使います。
- Codex の取得ではアカウントと利用枠の情報を読み取り、推論は要求しません。Claude の取得では `/usage` を実行し、CLI がローカルで処理したことを実行後に確認します。Antigravity の取得では `agy usage` を実行し、ターンとトークンを使わなかったことを実行後に確認します（上記参照）。
- 非公開 API やブラウザーの Cookie を使いません。
- CLI の出力から、利用枠の値（各枠の使用率・リセット時刻・取得した時刻）を保存します。Antigravity で未ログインを確認した場合は、以前の利用枠を消し、未ログインであることと確認時刻だけを保存します。保存先はキャッシュフォルダーです（[アンインストール](#アンインストール)を参照）。
- プロンプト・会話・作業ディレクトリ・アカウント識別子・トークンは、保存もログ出力もしません。

## 設定

変更は VS Code を再起動せずに反映します。

リモートのウィンドウ（Remote SSH・WSL・Dev Containers）では、すべてのホストに使う値は **ユーザー** タブで、そのホストだけに使う値は **リモート** タブで設定します。両方にあるときは、リモート設定を優先します。`executablePath` の設定は、ホストごとにパスが異なるため、リモートタブにだけ表示されます。

| 設定 | 既定値 | 説明 |
| --- | --- | --- |
| `aiUsagePanel.claude.enabled` | `true` | Claude Code の利用枠を読み取って表示します。オフにすると `claude` の新規起動を止めます。パネルとステータスバーからも Claude を隠します。実行中の利用枠の確認は完了まで続けます。 |
| `aiUsagePanel.claude.executablePath` | （空） | Claude Code CLI の絶対パス。空のときは PATH から `claude` を探します（Claude Code 拡張に同梱の `claude` は使いません）。ユーザー設定の値だけを使います。ワークスペースの設定の値は無視します。 |
| `aiUsagePanel.codex.enabled` | `true` | Codex の利用枠を読み取って表示します。オフのときは `codex` を起動しません。パネルとステータスバーにも Codex を表示しません。 |
| `aiUsagePanel.codex.executablePath` | （空） | Codex CLI の絶対パス。空のときは PATH から `codex` を探します。ユーザー設定の値だけを使います。ワークスペースの設定の値は無視します。 |
| `aiUsagePanel.antigravity.enabled` | `false` | Google Antigravity の利用枠を読み取って表示します。オフのときは `agy` を起動しません。オンにする前に [Google Antigravity](#google-antigravity) を確認してください。ワークスペースの設定の値は無視します。 |
| `aiUsagePanel.antigravity.executablePath` | （空） | Antigravity CLI の絶対パス。空のときは PATH から `agy` を探します。ユーザー設定の値だけを使います。ワークスペースの設定の値は無視します。 |
| `aiUsagePanel.refreshMode` | `manual` | すべてのサービスの利用枠を読み取るタイミング。`manual` は更新の操作をしたときだけ、`auto` は加えて起動時と下の間隔ごとに読み取ります。ワークスペースの設定の値は無視します。 |
| `aiUsagePanel.refreshIntervalSeconds` | `300` | `auto` のときに、利用枠を読み取る間隔（秒）。最小は 60 で、小さい値は 60 として扱います。失敗が続いたときは、間隔の代わりに 1 分・2 分・4 分…と最大 30 分まで延ばしながら再試行します。Claude の読み取りが CLI の中で処理されたと確認できなかったときは、手動で更新するまで Claude を自動では読み取りません。Antigravity は、この値に関わらず 5 分以上の間隔を空けます。 |
| `aiUsagePanel.staleAfterMinutes` | `15` | 最後に読み取った値を古い値として表示するまでの時間（分）。 |
| `aiUsagePanel.percentDisplay` | `used` | パーセントで表示する内容。`used` は使用量（`使用 22%` など）、`remaining` は残量（`残り 78%` など）。バーの色はどちらでも同じです。 |
| `aiUsagePanel.statusBar.enabled` | `true` | ステータスバーに利用枠を表示します。 |

## コマンド

- **AI Usage Panel: 利用状況を更新**（`aiUsagePanel.refresh`）: 有効なプロバイダをすべて更新します。
  - カード内の更新ボタンは、そのカードのプロバイダだけを更新します。
  - `auto` のときは、Claude や Antigravity の自動更新が止まっていても、利用枠を消費せずに取得できたと確認できたら再開します。
  - 更新中にもう一度実行した場合は、実行中の更新の終わりを待ちます。
- **AI Usage Panel: パネルを開く**（`aiUsagePanel.openPanel`）: パネルを開きます。
- **AI Usage Panel: 診断ログを開く**（`aiUsagePanel.openDiagnostics`）: 出力パネルの「AI Usage Panel」チャネルを開きます。
  - 読み取りの開始と終了・結果・エラーを記録します。
  - 各 CLI のバージョン・実行ファイルの探索元（ユーザー設定または PATH）・伏せ字にした実行パスも記録します。
  - プロンプト・会話・作業ディレクトリ・メールアドレス・アカウント ID・セッション ID・トークン・CLI の生の出力は記録しません。

## アンインストール

拡張機能ビューからアンインストールします。拡張は各 CLI の設定（`~/.claude/settings.json` など）を変更しないので、元に戻す作業はありません。

保存したデータを消すには、拡張が動作していたホストのキャッシュフォルダーを削除します。そのホストの OS に対応するパスを使います。

- Windows: `%LOCALAPPDATA%\AIUsagePanel`
- macOS: `~/Library/Caches/AIUsagePanel`
- Linux: `~/.local/state/ai-usage-panel`（`XDG_STATE_HOME` を設定しているときは `$XDG_STATE_HOME/ai-usage-panel`）

このフォルダーには、各サービスの最後の利用枠の値、一度に 1 つのウィンドウだけが読み取るためのロック、Claude や Antigravity の自動更新を止めたことの印、Antigravity を最後に取得した時刻が入ります。拡張は VS Code のストレージにある自身のフォルダー（`globalStorage/playree.ai-usage-panel`）で各 CLI を実行しますが、そこには何も保存しません。このフォルダーが開いているワークスペースのフォルダーの中にあるときは、代わりに OS の一時フォルダーに `ai-usage-panel-*` フォルダーを新しく作って使い、CLI の終了時に削除します。

## ライセンス

[MIT](LICENSE)
