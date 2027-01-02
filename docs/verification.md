# 技術検証（Phase 0）の結果

AIUP-2。公式の仕組みだけで Claude Code と Codex の利用枠を取得できるかを、実装の前に実機で確かめた記録。検証日は 2026-12-14（Linux）。Windows は AIUP-13 で 2026-12-23 に検証した（[Windows（AIUP-13）](#windowsaiup-13)）。Google Antigravity は AIUP-23 で 2027-01-01 に検証した（[Google Antigravity（AIUP-23）](#google-antigravityaiup-23)）。

## 結論

| 項目 | 結果 |
| --- | --- |
| Codex: 既存の ChatGPT ログインのまま `account/rateLimits/read` で取得できるか | 取得できる。値は Codex の `/status` 表示と一致した |
| Codex: 取得で利用枠が減らないか | 減らない（5 回読んでも値が変わらない。推論の要求は送らない） |
| Codex: 未ログイン・API キー認証のときの応答 | `account/read` で区別できる。`account/rateLimits/read` はどちらもエラー -32600 |
| Claude: ターミナル版の StatusLine で `rate_limits` を受け取れるか | 受け取れる。セッションの最初の応答の後から |
| Claude: VS Code 拡張版の StatusLine で `rate_limits` を受け取れるか | **受け取れない。拡張版は StatusLine のコマンドを実行しない** |
| Claude: StatusLine で利用枠が減らないか | 減らない（コマンドは 3 回実行されたが、API の要求はプロンプトの 1 回だけ） |
| Claude: `claude -p /usage` で取得できるか | **取得できる。** stream-json の `usage_report.rate_limits` に構造化された値が入る。パネルを使っていても拡張から取得できる |
| Claude: `/usage` で利用枠が減らないか | 検証した Linux と CLI バージョンでは減らなかった（`num_turns: 0`・`total_cost_usd: 0`）。定期実行の採用条件は後述 |
| Windows | どちらも exe を shell を介さずに起動すれば取得できる（AIUP-13。[Windows](#windowsaiup-13)） |
| macOS | **未検証** |

## 環境

| 項目 | 値 |
| --- | --- |
| OS | Ubuntu 24.04.5 LTS（x86_64。VS Code Remote の接続先） |
| VS Code | 1.150.0 |
| Claude Code（ターミナル版） | StatusLine の検証は 2.1.326、`/usage` の検証は 2.1.346（途中で自動更新された。`~/.local/bin/claude`） |
| Claude Code（VS Code 拡張版） | anthropic.claude-code 2.1.346（linux-x64。拡張に同梱の claude を使う） |
| Codex CLI | codex-cli 0.172.0（`~/.local/bin/codex`） |
| Node.js（検証用スクリプトの実行） | v24.15.0 |
| Claude のプラン | サブスクリプション（5 時間枠と週間枠がある） |
| Codex のプラン | ChatGPT Plus（`planType: "plus"`） |

`~/.claude/settings.json` と `~/.codex` のログインは変更していない。Claude の StatusLine は検証用の作業フォルダーの `.claude/settings.local.json` で設定し、Codex の未ログインと API キー認証の状態は一時的な `CODEX_HOME` で作った。

## Codex（`codex app-server`）

### 手順

[scripts/verify/codex-app-server-probe.mjs](../scripts/verify/codex-app-server-probe.mjs) で `codex app-server` を子プロセスとして起動し、stdio の改行区切りの JSON-RPC で次の順に送った（メッセージに `"jsonrpc": "2.0"` は付けない）。

1. `initialize`（`{ clientInfo: { name: "ai-usage-panel", title: "AI Usage Panel", version }, capabilities: null }`）
2. `initialized`（通知）
3. `account/read`（`{}`）
4. `account/rateLimits/read`（`{ excludeResetCreditDetails: true }`）を 3 秒おきに 5 回

```sh
node scripts/verify/codex-app-server-probe.mjs --repeat 5 --interval 3 --out <リポジトリの外のファイル>
CODEX_HOME=<空のディレクトリ> node scripts/verify/codex-app-server-probe.mjs                 # 未ログイン
printf '%s\n' sk-dummy... | CODEX_HOME=<別の空のディレクトリ> codex login --with-api-key            # ダミーの API キー
CODEX_HOME=<そのディレクトリ> node scripts/verify/codex-app-server-probe.mjs
```

### ChatGPT ログインでの結果

- `account/read` は `account: { type: "chatgpt", email, planType: "plus", workspaceName: null }`、`userId`、`requiresOpenaiAuth: true` を返した。生成された型（`codex app-server generate-ts`）にない `workspaceRouting`（`chatgptAccountId` を含む）も返った。
- `account/rateLimits/read` の結果は次のとおり（[test/fixtures/codex/rate-limits-read.chatgpt.json](../test/fixtures/codex/rate-limits-read.chatgpt.json)）。

| バケット | 窓 | `usedPercent` | `windowDurationMins` | `resetsAt` |
| --- | --- | --- | --- | --- |
| `codex`（`rateLimits` と `rateLimitsByLimitId.codex` が同じ値） | `primary` | 2 | 300（5 時間） | 1797230155（12/14 15:35:55 JST） |
| | `secondary` | 2 | 10080（週間） | 1797756008（12/20 17:40:08 JST） |

- `rateLimitsByLimitId` のバケットは `codex` だけだった。`limitName` は `null`。そのほかに `ordinaryUsageAllowed: true`、`credits: { hasCredits: false, unlimited: false, balance: "0" }`、`spendControlReached: false`、`rateLimitResetCredits: { availableCount: 0, credits: null }`、`accountId` が返った。
- Codex の `/status` の表示は「5 時間の上限: 残り 98%、リセット 15:35」「週ごとの利用上限: 残り 98%、リセット 12 月 20 日」。使用率 2% とリセット時刻のどちらも一致した。

### 利用枠が減らないこと

- 送ったメソッドは上の 4 種類だけで、`thread/start` や `turn/start` などの推論を始める要求は送っていない。
- `account/rateLimits/read` を 5 回読んで、`usedPercent` と `resetsAt` は 5 回とも同じだった。
- app-server は起動時にモデル一覧の取得（`/backend-api/codex/models`）を自分で行う（ダミーの API キーのときに stderr に 401 として出た）。推論ではない。

### 未ログイン・API キー認証での結果

| 状態 | `account/read` | `account/rateLimits/read` |
| --- | --- | --- |
| 未ログイン | `{ account: null, userId: null, requiresOpenaiAuth: true, workspaceRouting: null }` | エラー `{ code: -32600, message: "codex account authentication required to read rate limits" }` |
| API キー（ダミー） | `{ account: { type: "apiKey" }, userId: null, requiresOpenaiAuth: true, workspaceRouting: null }` | エラー `{ code: -32600, message: "chatgpt authentication required to read rate limits" }` |

エラーコードは同じなので、状態は `account/read` の `account` で区別する（メッセージの文言には依存しない）。

### 通知

- 届いた通知は `remoteControl/status/changed`（`installationId`・`serverName` を含む）、`account/updated`（`{ authMode: "chatgpt", planType: "plus", reason: "workspaceRoutingReady" }`）、`configWarning`（後述）。
- `account/rateLimits/updated` は、読み取りだけでは届かなかった。

### 起動するディレクトリ

app-server は起動したディレクトリの `.codex/config.toml` を読みにいく。信頼していないプロジェクトでは読み込みを止めて `configWarning` を出す。ワークスペースと関係のないディレクトリで起動すると `configWarning` は出なかった。検証スクリプトは再実行時もワークスペースの設定を読み込まないよう、新規の一時ディレクトリで app-server を起動し、終了後に削除する。

## Claude Code（StatusLine）

### 手順

検証用の作業フォルダーに次の `.claude/settings.local.json` を置き、そのフォルダーで (a) ターミナルで `claude` を起動、(b) VS Code で開いて Claude Code 拡張のパネルを使用、のそれぞれで短いプロンプトを 1 回送った。

```json
{
  "statusLine": {
    "type": "command",
    "command": "node \"<リポジトリ>/scripts/verify/statusline-capture.mjs\" \"<リポジトリの外の出力ディレクトリ>\"",
    "refreshInterval": 30
  }
}
```

[scripts/verify/statusline-capture.mjs](../scripts/verify/statusline-capture.mjs) は、受け取った stdin の JSON を実行ごとに 1 ファイルとして保存する。環境変数 `CLAUDE_CODE_ENTRYPOINT` も記録する。

### ターミナル版の結果

コマンドは 3 回実行された（`CLAUDE_CODE_ENTRYPOINT=cli`）。

| 時刻（JST） | きっかけ | `rate_limits` |
| --- | --- | --- |
| 13:02:46 | セッション開始 | なし（[statusline.before-first-response.json](../test/fixtures/claude/statusline.before-first-response.json)） |
| 13:03:14 | アシスタントの応答 | `five_hour: { used_percentage: 16, resets_at: 1797223200 }`、`seven_day: { used_percentage: 44, resets_at: 1797328800 }`（[statusline.with-rate-limits.json](../test/fixtures/claude/statusline.with-rate-limits.json)） |
| 13:03:17 | 特定していない（`refreshInterval` の可能性がある） | 直前と同じ |

- `rate_limits` は、ドキュメントどおりセッションの最初の応答の後から入った。`used_percentage` は整数だった（ドキュメントでは小数もありうる）。`spend_limit` はなかった。
- `resets_at` は 12/14 13:40 JST と 12/15 19:00 JST。13:20 ごろの `/usage` の表示（「resets Dec 14, 1:40pm」「resets Dec 15, 7pm」）と一致した。使用率は `/usage` の 17%・45% より 1 ポイントずつ低いが、間に VS Code 拡張版で 1 往復しているので、その分の増加と考えられる。値の厳密な突き合わせは AIUP-5 の受け入れ条件で行う。
- stdin の JSON には、ドキュメントにない `scratchpad_dir`（作業フォルダーのパスを含む）も入っていた。`session_id`・`transcript_path`・`cwd`・`workspace`・`prompt_id` と同様に保存してはいけない。

### VS Code 拡張版の結果

- 同じフォルダーで拡張版のセッション（記録上の entrypoint は `claude-vscode`、バージョン 2.1.346）を使ったが、**StatusLine のコマンドは 1 回も実行されなかった**。13:19 ごろと 13:33 ごろの 2 回、同じセッションでプロンプトを送って試したが、どちらも実行されなかった。
- 拡張版には独自の「Account and usage」画面があり、13:33 ごろに 5 時間枠 23%（リセット 13:40）、週間枠 46%（リセット 12/15 19:00）と表示された。リセット時刻はターミナル版の StatusLine の値と同じ。
- 拡張の webview には利用枠のイベント（`rate_limit_event`）を扱うコードがあり、拡張版も内部では利用枠の情報を受け取っているとみられる。ただし、それを外から取り出す公開された仕組みはない。

### 利用枠が減らないこと

- ドキュメントに「The status line runs locally and does not consume API tokens.」とある。
- ターミナル版のセッションの `/usage` は「Prompt cache (main): 1 request」で、コマンドを 3 回実行しても API の要求はプロンプトの 1 回だけだった。2 回目と 3 回目の `used_percentage` も同じだった。

## Claude Code（`claude -p /usage`）

VS Code 拡張版で StatusLine が使えないため、追加で検証した。`/usage` を print モードで実行する方法は、Web の記事（2026-12-06）で紹介されていたもの。記事では `--output-format json` の文章を正規表現で読んでいたが、`stream-json` にすると構造化された値が得られる。

### 手順

[scripts/verify/claude-usage-probe.mjs](../scripts/verify/claude-usage-probe.mjs) で、ワークスペースと関係のないディレクトリから shell を介さずに次を実行した。

```sh
claude -p /usage --output-format stream-json --verbose --no-session-persistence --safe-mode
```

- `--no-session-persistence`: セッションのファイルを残さない（実行の前後で `~/.claude/projects` の JSONL の数は変わらなかった）。
- `--safe-mode`: ユーザーのフック・MCP サーバー・プラグインなどを無効にする。付けないと、ユーザーの SessionStart フックが動いた（stream-json に `hook_started` が出た）。付けると出なかった。認証はそのまま使える。管理者が設定した一部の構成は引き続き適用される。[Claude Code CLI リファレンス](https://code.claude.com/docs/en/cli-reference)
- `--bare` は OAuth を読まなくなるので、サブスクリプションの `/usage` には使えない。
- 実行は約 1 秒。

### 結果

出力は `system:init`・`system:commands_changed`・`assistant`・`result:success` の 4 行（[test/fixtures/claude/usage.stream.jsonl](../test/fixtures/claude/usage.stream.jsonl) は init・assistant・result の 3 行。init は判定に使う項目と識別子の項目だけを残した）。assistant メッセージの `usage_report.rate_limits` は次の形だった。

```json
{
  "limits": [
    { "kind": "session", "group": "session", "percent": 4, "resets_at": "2026-12-14T09:40:00.585091+00:00", "scope": null, "severity": "normal", "is_active": false },
    { "kind": "weekly_all", "group": "weekly", "percent": 47, "resets_at": "2026-12-15T10:00:00.585116+00:00", "scope": null, "severity": "normal", "is_active": true }
  ],
  "extra_usage": { "is_enabled": false, "monthly_limit": null, "used_credits": null, "utilization": null, "currency": null }
}
```

- `kind: "session"` が 5 時間枠、`kind: "weekly_all"` が週間枠。`percent` は整数、`resets_at` は ISO 8601 の文字列。
- 同じ値が `/usage` の文章（「Current session: 4% used · … resets Dec 14, 6:40pm」「Current week (all models): 47% used · … resets Dec 15, 7pm」）にも出る。文章は分単位までで、表示形式も仕様ではないので読まない。
- パネルの `/usage` も同じコマンド。13:20 ごろにパネルで実行した `/usage` は 17%・45% で、リセット時刻は StatusLine の値と同じだった。
- `usage_report` も `--output-format stream-json` の `/usage` の出力の形も、公開された仕様ではない。

### 利用枠が減らないこと

- result は `local_command: "usage"`・`num_turns: 0`・`total_cost_usd: 0`・`duration_api_ms: 0`。assistant メッセージの `model` は `<synthetic>` で、トークンの使用量はすべて 0。
- 2 回続けて実行しても同じだった。
- shell を介すと `/usage` がパスに変換され、普通のプロンプトとして送られて利用枠を消費することがある（Git Bash のパス変換。記事による）。shell を介さずに spawn すれば起きない。

### 未ログイン・API キー・クラウドプロバイダーでの結果（AIUP-5 で追加）

空の `CLAUDE_CONFIG_DIR`（未ログイン）、ダミーの `ANTHROPIC_API_KEY`、`CLAUDE_CODE_USE_BEDROCK=1`（認証情報なし）で同じコマンドを実行した（Claude Code 2.1.346、Linux）。どれも result は `local_command: "usage"`・`num_turns: 0`・`total_cost_usd: 0`・`is_error: false` で、assistant メッセージに `usage_report` がなく、文章は `/cost` と同じ「Estimated cost: $0.0000 …」だった。ログイン済みと未ログインの `system:init` には同じ認証情報が出る。利用枠が欠けた理由を確かめるため、同じ CLI の `claude --safe-mode auth status` の JSON と終了コードを確認した。

| 状態 | `apiKeySource` | `served_by_anthropic` | `usage_report` | `auth status` の終了コード・`loggedIn`・`authMethod` |
| --- | --- | --- | --- | --- |
| サブスクリプションでログイン済み | `none` | `true` | あり | 取得成功時は実行不要 |
| 未ログイン | `none` | `true` | なし | `1`・`false`・`none` |
| API キー | `ANTHROPIC_API_KEY` | `true` | なし | `0`・`true`・`api_key` |
| Amazon Bedrock | `none` | `false` | なし | `0`・`true`・`third_party` |

- 拡張は `usage_report` がないときだけ `auth status` を実行する。未ログイン、API キー（キーのヘルパーを含む）、クラウドプロバイダーは終了コードと JSON の項目がそろった場合に判定する。サブスクリプションでログイン済みでも出力が欠けた場合や、認証状態を読み取れない場合は取得失敗としてバックオフする。
- `auth status` の出力には設定ディレクトリやメールアドレスなども含まれる。判定には `loggedIn` と `authMethod` だけを使い、生の出力を保存・記録しない。
- ログイン期限切れのトークン、サブスクリプション以外の OAuth ログイン（Console の請求など）の出力は確認していない。

### 採らなかった方法

- **`rate_limit_event`（stream-json）:** `claude -p` に短いプロンプトを送ると、`rate_limit_info.unifiedWindows.five_hour / seven_day` に `utilization`（0〜1、0.01 刻み）と `resetsAt`（Unix 秒）が入ったイベントが届いた。2 ターン目には届かず、値が変わったときだけ出るとみられる。拡張から読むには Claude Code 拡張の設定 `claudeCode.claudeProcessWrapper` で起動を中継するしかなく、パネルの通信をすべて中継することになるので採らない（この確認では短いプロンプトを 3 回送った）。
- **transcript の JSONL:** パネルで `/usage` を実行すると、その結果が `~/.claude/projects` の会話ファイルに残る。会話のファイルは読まない方針なので採らない。
- **StatusLine を書き出す記事（2026-05-30）:** こちらの StatusLine 方式と同じで、記事自身も、パネルは statusLine を描画しないとしている。

## Windows（AIUP-13）

検証日は 2026-12-23。

### 環境

| 項目 | 値 |
| --- | --- |
| OS | Windows 11 Pro 10.0.26300（x64） |
| VS Code | 1.151.1（x64） |
| AI Usage Panel | 0.1.1 |
| Claude Code | 2.1.357。ネイティブ版 `%USERPROFILE%\.local\bin\claude.exe` |
| Codex CLI | codex-cli 0.180.0。ネイティブ版 `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`（`bin` は `%USERPROFILE%\.codex\packages\standalone\current\bin` へのジャンクション） |
| npm 版（比較用） | `@anthropic-ai/claude-code` 2.1.357、`@openai/codex` 0.180.0。一時フォルダーに `npm install -g --prefix` で入れた |
| Node.js（検証用スクリプトの実行） | v24.21.0 |

### 結論

- **`claude.exe`・`codex.exe` の絶対パスを `shell: false` で起動する。** 拡張の今の実装（PATH から `<command>.exe` を探して直接起動する）のままでよい。
- npm 版でも、パッケージに同梱の exe を直接起動すれば同じように動く。npm 版の利用者は `aiUsagePanel.<provider>.executablePath` にその exe を指定できる。
- npm の shim（`.cmd`）は `shell: false` では起動できない（`EINVAL`）。

### `codex app-server` の起動方法

それぞれの方法で起動し、`initialize`・`account/read`・`account/rateLimits/read` を送った。

| 起動方法 | 結果 | app-server までの子孫プロセス |
| --- | --- | --- |
| ネイティブ版の exe、`shell: false` | 取得できる | なし（直接起動） |
| npm 版の `codex.cmd`、`shell: false` | **起動できない**（`spawn` が `EINVAL` を投げる） | — |
| npm 版の `codex.cmd`、`shell: true` | 取得できる。Node.js が引数を渡すことへの警告（DEP0190）を出す | `node.exe` → `codex.exe`（起動した `cmd.exe` の下） |
| npm 版の `bin/codex.js` を `node` で起動 | 取得できる | `codex.exe`（起動した `node.exe` の下） |
| npm 版に同梱の `codex.exe`、`shell: false` | 取得できる | なし（直接起動） |

- npm 版に同梱の exe は `node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe` にあった。この場所は公開された仕様ではない。
- 停止は「stdin を閉じて `kill`（拡張と同じ）」「stdin を閉じるだけ」「`kill` だけ」の 3 通りを試した。起動できた 4 つの方法のどれでも、約 1.5 秒後に子孫プロセスは残っていなかった。stdin を閉じるだけのときは終了コード 0 で終わった。
- 既存の ChatGPT ログインのまま、5 時間枠（`windowDurationMins: 300`）と週間枠（10080）が取れた。応答のキーと値の型は Linux のサンプルと同じだったので、サンプルは追加していない。
- 使用率 0% の 5 時間枠の `resetsAt` は、読むたびに「読んだ時刻の 5 時間後」へ動いた。5 回の読み取りで使用率は変わらなかった（5 時間枠 0%、週間枠 26%）。
- 読み取り中に、Linux では届かなかった通知 `skills/changed` が届いた。拡張は `account/rateLimits/updated` 以外の通知を無視する。

### `claude -p /usage` の起動方法

| 起動方法 | 結果 |
| --- | --- |
| ネイティブ版の exe、`shell: false`（2 回） | 取得できる。`local_command: "usage"`・`num_turns: 0`・`total_cost_usd: 0`・`duration_api_ms: 0` |
| npm 版に同梱の `bin/claude.exe`、`shell: false` | 同上 |

- 応答（assistant メッセージと result）のキーと値の型は Linux のサンプルと同じだった。実行は約 1 秒。
- 正常に終わったときも、途中で `kill` したときも、子プロセスは残らなかった。

shell を介す方法は、本物の `claude` では試していない（`/usage` が変換されると、プロンプトとして送られて利用枠を消費するため）。代わりに、引数を表示するだけのダミーの shim で `/usage` がどう渡るかを確かめた。

| 起動方法 | 渡った引数 |
| --- | --- |
| `.cmd`、`shell: false` | 起動できない（`EINVAL`） |
| `.cmd`、`shell: true`（`cmd.exe`） | `/usage` のまま。空白を含むパスは、引用符で囲まないと起動できない |
| Git Bash から sh の shim | **`C:/Program Files/Git/usage` に変わる** |
| Git Bash から sh の shim、`MSYS_NO_PATHCONV=1` | `/usage` のまま |

Git Bash を介すと `/usage` が実際にパスへ変わる。shell を介さない方針を続ける。

### CLI を導入した直後に「CLI が見つかりません」になる

- VS Code の起動中に Codex CLI を導入したところ、拡張は「PATH に CLI が見つかりません」と表示した。導入でユーザー環境変数の PATH は更新されたが、動いている VS Code と拡張ホストは起動したときの PATH を持ち続けていた。
- 導入の後に拡張が起動し直しても（VS Code を終了しないまま、4 つのウィンドウで計 4 回）、見つからないままだった。
- 対処は、VS Code を完全に終了して（すべてのウィンドウを閉じて）起動し直すこと。起動し直すと、設定を変えずに PATH から `codex.exe` が見つかり、値を取得できた。

### 実際の拡張での確認

Marketplace 版の 0.1.1 を、VS Code を起動し直してから確かめた。

- Codex と Claude のどちらも PATH から exe が見つかり、取得に成功した（起動直後の取得は Codex が約 2 秒、Claude が 1〜1.5 秒）。
- Codex の値は、Codex の `/status` の表示と一致した（5 時間枠は使用 0%、週間枠は使用 26% でリセットは 12/27 08:54 JST）。
- 拡張ホストが停止すると（終了コード 0）、拡張が起動した `codex app-server` も終了し、残らなかった。`claude` は取得のたびに終わるので、そのときは動いていなかった。
- Codex CLI は、拡張とは別に常駐の `codex.exe app-server … --managed-daemon` と `codex.exe app-server daemon pid-update-loop` を動かしていた。ChatGPT 拡張も自分の `codex.exe app-server` を動かす。残ったプロセスを調べるときは、親プロセスと実行パスで見分ける。

## Google Antigravity（AIUP-23）

検証日は 2027-01-01。Ubuntu 24.04（x86_64）、Antigravity CLI 1.6.7（`~/.local/bin/agy`）、Google アカウントでログイン済み。Windows と macOS では検証していない。

### 手順

[scripts/verify/agy-usage-probe.mjs](../scripts/verify/agy-usage-probe.mjs) で、ワークスペースと関係のないディレクトリから shell を介さずに `agy usage --json` を実行した。未ログインと MCP の確認には、空の `HOME` を使った。オフラインは、つながらない `HTTPS_PROXY` で再現した。

### 結果

- 終了コード 0、stderr は空。実行時間は 1 回ごとに違い、約 1〜4 秒だった。出力は 1 つの JSON（[usage.json](../test/fixtures/antigravity/usage.json)）。
- `command.data.groups[].buckets[]` に枠が入る。`Gemini Models` は `gemini-weekly`・`gemini-5h`、`Claude and GPT models` は `3p-weekly`・`3p-5h`。
- 各枠は `window`（`5h`・`weekly`）と `remaining_fraction`（0〜1 の残量）を持つ。
- `reset_time` は ISO 8601。未使用の `3p-*` では項目ごと省かれる。未使用の `gemini-5h` では、取得のたびに「今から 5 時間後」へ動く。
- `--json` の出力の形は公開された仕様ではない。
- `remaining_fraction` がないときは不明として扱い、使い切った（0）とはみなさない。公式の CHANGELOG（1.5.28）に、残量の情報がない枠を 0 と出していた不具合を直し、情報がないときは `remaining_amount` と `remaining_fraction` を省くようにしたとある。使い切った枠の実際の出力は確認していない。

### 利用枠が減らないこと

- `num_turns` と `usage.total_tokens` は 0、`conversation_id` は空。会話も増えなかった。
- 3 回続けて実行しても、`gemini-weekly` の `remaining_fraction` は 0.99778 のままだった。数時間後にも約 7 分の間に何度か実行したが、`gemini-weekly`（0.9846497）と `gemini-5h`（0.94747895）は変わらなかった。

### 取得できないとき

| 状態 | `agy usage --json` | `agy login --status` |
| --- | --- | --- |
| 未ログイン | 終了コード 1、stdout は空 | 終了コード 1、stderr に `not signed in` |
| ダミーの `GEMINI_API_KEY` だけ | 終了コード 1、stdout は空 | 終了コード 1、stderr に `not signed in` |
| ログイン済みでオフライン | 終了コード 1、stdout は空（約 7 秒） | **終了コード 1**、stderr に `could not verify saved credentials` |
| ログイン済み | 終了コード 0 | 終了コード 0、stdout に**メールアドレス** |

- オフラインでも `login --status` は 1 になる。未ログインかどうかは、終了コードと stderr の `not signed in` の両方で判定する。文言が変わったときは、未ログインと決めつけずに取得の失敗として表示する。
- `login --status` の出力は保存もログ出力もしない。

### 利用者の MCP サーバーが起動する

- `agy usage` は、`~/.gemini/config/mcp_config.json` の MCP サーバーを起動する。空の `HOME` にダミーの stdio サーバーを設定して確かめた（実行が終わると、ダミーのプロセスも終わった）。`agy --version` と `agy login --status` では起動しない。
- 1 回の実行だけ止める方法は見つからなかった。`--no-server` を付けても起動する。`--settings '{"mcpServers":{}}'` は `unknown setting` になる。公式ドキュメントにも、Claude Code の `--safe-mode` に当たるものはない。
- 設定ファイルは変更しない方針なので、README と設定の説明に書いて、利用者の判断に任せる。
- hook が動くかどうかは確認できていない。

### 採用した条件

- 既定はオフ。規約の扱いが明確でないため（現行の規約は公式 CLI の非対話の実行を認めている。2026-11-23 のフォーラムの回答は `/usage` も非サポートとしている）。
- 自動更新は、マシン全体で前回の実行から 5 分以上空ける。最後に実行した時刻を `antigravity-usage.last-run` に書き、ロックの中で確かめる。失敗した実行も数える。早すぎて取得しなかったときは、次の自動更新を前回の実行の時刻から数える。
- 回帰テストでは、手動更新時に時刻ファイルの書き込みが途中で失敗しても、一時ファイルからの置換前なので前回の時刻が残り、別ウィンドウの自動取得が抑止されることを確認した。
- 正常な空のレポートも共有キャッシュに保存する。擬似 CLI で4枠から0枠に変え、別ウィンドウが再取得せず以前の枠を消すことを確認した。
- `agy` が終わってもパイプが閉じないときは、1 秒だけ待って結果を使う。起動された MCP サーバーがパイプを持ち続けることがあるため。
- `agy usage` の実行前に停止の印を保存する。保存できなければ実行しない。消費がないと出力から確かめられない場合、実行が終わらなかった場合（タイムアウト・VS Code の終了による中断・シグナルでの終了）、実行中に拡張ホストが異常終了した場合は印が残り、手動更新で確認できるまで全ウィンドウの自動更新が止まる。例外として、`agy` が自分で 0 以外の終了コードで終わり、何も出力しなかった場合（未ログインやオフライン。上の表）と、`agy` を起動できなかった場合は、今回作った印だけを消し、以前からの停止は解除しない。
- 未ログインの確認まで同じロックを保持する。未ログインが確定したらキャッシュの利用枠を空にして `signedOut: true` を保存する。擬似 CLI と実際のキャッシュファイルを使い、ほかのウィンドウで未ログインの案内に切り替わり、再ログイン後の取得で値が戻ることを確認した。

## 未検証の項目

| 項目 | 理由・扱い |
| --- | --- |
| Windows の StatusLine のコマンド形式 | 取得元に StatusLine を使わないので検証しない |
| Windows で、stdin が閉じても終わらない app-server を npm の shim 経由で止めた場合 | 再現できていない。拡張は shim を起動しないので影響しない |
| `/usage` の `limits` に `session`・`weekly_all` 以外の `kind` が入る場合（モデル別の週間枠など） | このアカウントでは 2 種類だけだった |
| macOS | 検証する環境がない |
| Antigravity の Windows・macOS、週間枠だけのプラン、使い切った枠、`disabled` の枠 | 検証する環境・アカウントがない |
| `account/rateLimits/updated` の実際の形 | 読み取りだけでは届かない。Codex で作業中に届くと考えられる |
| 複数バケット・`windowDurationMins` が 300・10080 以外の応答 | このアカウントでは `codex` バケットだけだった |

## 実装への示唆

### AIUP-4（Codex プロバイダ）

- app-server はワークスペースの外（ホームディレクトリや拡張のストレージ）を作業ディレクトリにして起動する。ワークスペースの `.codex/config.toml` の影響を受けないようにするため。
- `account/read` と `account/rateLimits/read` の応答には `email`・`userId`・`accountId`・`workspaceRouting.chatgptAccountId` が入り、通知には `installationId`・`serverName` が入る。応答をそのままログに出さない。stderr にもパスやリクエスト ID が出るので要約だけにする。
- 認証の状態は `account/read` の `account`（`null`・`type: "apiKey"`・`type: "chatgpt"`）で判定する。
- 5 時間枠と週間枠は `windowDurationMins`（300・10080）で判定できる。今回は `primary` が 5 時間、`secondary` が週間だったが、位置で決めつけない。
- `initialize` の `clientInfo.name` は User-Agent の先頭（`ai-usage-panel/0.172.0 …`）に使われる。
- `account/rateLimits/updated` は読み取りだけでは届かないので、定期的な読み取りを主にする。

### AIUP-5・AIUP-6（Claude）

- `claude -p /usage` は、VS Code 拡張のパネルを使う利用者にも対応できる取得元の候補。採用できれば `~/.claude/settings.json` の変更は不要になる。
- 検証時は shell を介さず、ワークスペースの外を作業ディレクトリにして、`-p /usage --output-format stream-json --verbose --no-session-persistence --safe-mode` で起動した。
- **定期実行の採用条件は、通常のプロンプトへのフォールバックを起動前に防げること。** 検証結果は Linux の Claude Code 2.1.346 で観測した挙動に限る。終了コードと result の `local_command: "usage"`、`num_turns: 0`、`total_cost_usd: 0` は実行後に確認できる項目であり、その実行で既に発生した利用枠の消費は防げない。フォールバックを防ぐ方法が確認できるまでは定期実行を採用しない。
  - **AIUP-5 での判断:** 同じマシン上のウィンドウでロックを共有し、一度に 1 回だけ起動する。`claude --version` が正常終了して検証済みの 2.1.346 以上を確認できたら、先に未検証の印をディスクへ作ってから `/usage` を起動する。result の 3 項目を確認できたときに印を消す。タイムアウトや途中終了で印が残ったときは、VS Code を再起動しても自動で再試行しない。手動更新で再度検証する。
- `usage_report.rate_limits.limits` を厳格に検証する。`kind` が `session` なら 5 時間枠、`weekly_all` なら週間枠。それ以外は別の枠として保持し、合算しない。形が合わなければ不明とし、文章の解析で補わない。
- 定期実行の採用条件を満たした場合、定期更新の間隔は Codex と同じ考え方にし（既定 300 秒・最小 60 秒）、失敗したらバックオフする。
- stream-json には `session_id`・`cwd`・メモリのパスなども入るので、生の出力をログに出さない。

## サンプルと検証用スクリプト

- 匿名化した応答: [test/fixtures/codex/](../test/fixtures/codex/)、[test/fixtures/claude/](../test/fixtures/claude/)、[test/fixtures/antigravity/](../test/fixtures/antigravity/)。Codex は JSON-RPC のメッセージ全体（`id` と `result` または `error`）を 1 ファイルずつ、Claude の `/usage` は stream-json の行（JSONL）を置いている。`/usage` の文章のうち、使用状況の分析（「What's contributing to your usage?」以降）は削った。
- [scripts/verify/anonymize.mjs](../scripts/verify/anonymize.mjs): JSON と JSONL に対応する。識別子のキー（メールアドレス・アカウント・ユーザー・セッション・パスなど。一覧とプレースホルダーは [scripts/verify/sensitive-keys.mjs](../scripts/verify/sensitive-keys.mjs)）の値を置き換え、ほかの文字列に含まれるメールアドレス・UUID・ホームディレクトリ・ユーザー名・ホスト名も置き換える。出力は目で確認してからコミットする。
- [test/fixtures.test.ts](../test/fixtures.test.ts): `test/fixtures/` のすべての JSON・JSONL に、メールアドレス・UUID（すべて 0 のものを除く）・`/home/user` 以外のホームのパス（macOS・Windows の形を含む）・`/tmp` のパスがないこと、識別子のキーの値がキーごとに決まったプレースホルダー（`sensitive-keys.mjs`）か null であることを検査する。
- 生のキャプチャ（識別子を含む）はリポジトリの外に保存する。Linux では実行ユーザーだけが読み書きできる権限で新規ファイルを作る。`--out` には存在しないファイル名を指定する。
