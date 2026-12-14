# 技術検証（Phase 0）の結果

AIUP-2。公式の仕組みだけで Claude Code と Codex の利用枠を取得できるかを、実装の前に実機で確かめた記録。検証日は 2026-12-14。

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
| Windows・macOS | **未検証**（今回は Linux だけを検証する方針。Windows は別チケットで行う） |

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

空の `CLAUDE_CONFIG_DIR`（未ログイン）、ダミーの `ANTHROPIC_API_KEY`、`CLAUDE_CODE_USE_BEDROCK=1`（認証情報なし）で同じコマンドを実行した（Claude Code 2.1.346、Linux）。どれも result は `local_command: "usage"`・`num_turns: 0`・`total_cost_usd: 0`・`is_error: false` で、assistant メッセージに `usage_report` がなく、文章は `/cost` と同じ「Estimated cost: $0.0000 …」だった。区別は `system:init` の項目でできる。

| 状態 | `apiKeySource` | `served_by_anthropic` | `usage_report` | フィクスチャ |
| --- | --- | --- | --- | --- |
| サブスクリプションでログイン済み | `none` | `true` | あり | `usage.stream.jsonl` |
| 未ログイン | `none` | `true` | なし | `usage.unauthenticated.stream.jsonl` |
| API キー | `ANTHROPIC_API_KEY` | `true` | なし | `usage.api-key.stream.jsonl` |
| Amazon Bedrock | `none` | `false` | なし | `usage.bedrock.stream.jsonl` |

- 拡張は `usage_report` がないとき、`served_by_anthropic: false` または `apiKeySource` が `none` 以外なら unsupported、`apiKeySource: "none"` かつ `served_by_anthropic: true` なら unauthenticated とする。どちらにも当たらなければ取得失敗とする。文章は読まない。
- フィクスチャの init は判定に使う項目（`apiKeySource`・`served_by_anthropic`・`claude_code_version`・`model`）と識別子の項目（匿名化済み）だけを残した。
- ログイン期限切れのトークン、サブスクリプション以外の OAuth ログイン（Console の請求など）の出力は確認していない。

### 採らなかった方法

- **`rate_limit_event`（stream-json）:** `claude -p` に短いプロンプトを送ると、`rate_limit_info.unifiedWindows.five_hour / seven_day` に `utilization`（0〜1、0.01 刻み）と `resetsAt`（Unix 秒）が入ったイベントが届いた。2 ターン目には届かず、値が変わったときだけ出るとみられる。拡張から読むには Claude Code 拡張の設定 `claudeCode.claudeProcessWrapper` で起動を中継するしかなく、パネルの通信をすべて中継することになるので採らない（この確認では短いプロンプトを 3 回送った）。
- **transcript の JSONL:** パネルで `/usage` を実行すると、その結果が `~/.claude/projects` の会話ファイルに残る。会話のファイルは読まない方針なので採らない。
- **StatusLine を書き出す記事（2026-05-30）:** こちらの StatusLine 方式と同じで、記事自身も、パネルは statusLine を描画しないとしている。

## 未検証の項目

| 項目 | 理由・扱い |
| --- | --- |
| Windows の StatusLine のコマンド形式（Git Bash 経由・PowerShell 経由） | 今回は Linux だけの方針。別チケットで検証する。ドキュメントでは、Git Bash があれば Git Bash、なければ PowerShell で実行され、パスは `/` 区切りで書く必要がある |
| Windows での `codex app-server` の spawn（npm の shim `codex.cmd` と exe） | 同上 |
| Windows での `claude -p /usage` の spawn と結果 | 同上 |
| `/usage` の `limits` に `session`・`weekly_all` 以外の `kind` が入る場合（モデル別の週間枠など） | このアカウントでは 2 種類だけだった |
| macOS | 同上 |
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
  - **AIUP-5 での判断:** 次の対策を合わせて定期実行を採用した。(1) 実行のたびに `claude --version` を読み、検証済みの 2.1.346 未満（または読めない）なら `/usage` を実行しない。(2) 実行後に result の 3 項目を確かめ、外れたとき（result がない・タイムアウトを含む）は自動更新を止める。(3) 止めた状態を拡張の globalState に保存し、どのウィンドウも自動実行の前にこれを読む。ウィンドウの再読み込みや VS Code の再起動のあとも、利用者が手動で更新するまで再開しない。再読み込みなどで実行を途中で止めて result を確かめられなかった場合も止める。これで、将来の CLI の変更でフォールバックが起きても、消費は手動更新 1 回あたり最大 1 回にとどまる。
- `usage_report.rate_limits.limits` を厳格に検証する。`kind` が `session` なら 5 時間枠、`weekly_all` なら週間枠。それ以外は別の枠として保持し、合算しない。形が合わなければ不明とし、文章の解析で補わない。
- 定期実行の採用条件を満たした場合、定期更新の間隔は Codex と同じ考え方にし（既定 300 秒・最小 60 秒）、失敗したらバックオフする。
- stream-json には `session_id`・`cwd`・メモリのパスなども入るので、生の出力をログに出さない。

## サンプルと検証用スクリプト

- 匿名化した応答: [test/fixtures/codex/](../test/fixtures/codex/)、[test/fixtures/claude/](../test/fixtures/claude/)。Codex は JSON-RPC のメッセージ全体（`id` と `result` または `error`）を 1 ファイルずつ、Claude の `/usage` は stream-json の行（JSONL）を置いている。`/usage` の文章のうち、使用状況の分析（「What's contributing to your usage?」以降）は削った。
- [scripts/verify/anonymize.mjs](../scripts/verify/anonymize.mjs): JSON と JSONL に対応する。識別子のキー（メールアドレス・アカウント・ユーザー・セッション・パスなど。一覧とプレースホルダーは [scripts/verify/sensitive-keys.mjs](../scripts/verify/sensitive-keys.mjs)）の値を置き換え、ほかの文字列に含まれるメールアドレス・UUID・ホームディレクトリ・ユーザー名・ホスト名も置き換える。出力は目で確認してからコミットする。
- [test/fixtures.test.ts](../test/fixtures.test.ts): `test/fixtures/` のすべての JSON・JSONL に、メールアドレス・UUID（すべて 0 のものを除く）・`/home/user` 以外のホームのパス（macOS・Windows の形を含む）・`/tmp` のパスがないこと、識別子のキーの値がキーごとに決まったプレースホルダー（`sensitive-keys.mjs`）か null であることを検査する。
- 生のキャプチャ（識別子を含む）はリポジトリの外に保存する。Linux では実行ユーザーだけが読み書きできる権限で新規ファイルを作る。`--out` には存在しないファイル名を指定する。
