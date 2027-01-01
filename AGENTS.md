# AGENTS.md

このリポジトリで作業する AI コーディングエージェント（Claude Code・Codex など）への指示。CLAUDE.md はこのファイルを取り込む（`@AGENTS.md`）だけなので、指示はこのファイルに書く。このファイルは Codex の既定の読み込み上限（32 KiB）以内に保つ（`test/agentsMd.test.ts` が検査する）。

## チケット

- 作業はすべて Devuntu のチケット（ボード `AIUP`）で管理する。チケットのない依頼に対応するときは、ファイルを変更する前にボード `AIUP` にチケットを作成する（同じ内容のチケットが既にあればそれを使う）。
- チケットには内容と受け入れ条件を書き、作業を始めたら状態を doing にする。PR を作ったらチケットにリンクする。

## ブランチ運用

- `main` で直接作業・コミットしない。ファイルを変更する前に、最新の `main` からチケットの ID で作業ブランチ `feature/AIUP-<番号>`（例 `feature/AIUP-1`）を作成して切り替える。
- `main` への反映は PR 経由で行う。
- PR を作る前に、差分をセルフコードレビュー（Claude Code は `/code-review`、Codex は `/review` または `codex review --base main`）し、指摘を反映してから PR を作る。

## コミット

- コミットメッセージは変更内容を日本語の 1 行にまとめる（本文は書かない）。
- 末尾にチケット ID を付ける（例: `プロジェクトの雛形を作成 (AIUP-1)`）。
- コミットと Pull Request には、個人情報（氏名・メールアドレス）や URL を含めない（`Co-Authored-By` などの署名の行も付けない）。

## Pull Request

- 説明は箇条書き程度に簡潔にまとめる。
- CodeRabbit の手動レビュー依頼や再実行は、人が必要なタイミングで行う。AI は `@coderabbitai review` などのコメント投稿、`Trigger review` チェックボックスの操作、API などを使って CodeRabbit のレビューを起動しない。
- レビューの指摘に対応したら、指摘ごとのスレッドに、修正したコミットと内容（対応しない場合はその理由）を返信する。返信に `@coderabbitai` やコマンドは書かない。

## 概要

VS Code 拡張「AI Usage Panel」（`playree.ai-usage-panel`）。Claude Code・Codex CLI・Google Antigravity（既定オフ）のサブスクリプションの利用枠（5 時間枠・週間枠）の使用量とリセットまでの時間を、ステータスバーとサイドバーのパネルに表示する。利用者向けの仕様は [README.md](README.md)（英語）・[README.ja.md](README.ja.md)（日本語）が正（英日を同じ内容で保守する）。

守ること:

- 公式 CLI の仕組みだけを使う。Claude は Claude Code CLI の `/usage` の構造化出力（`claude -p /usage --output-format stream-json` の `usage_report.rate_limits`。プロンプトは送らない）、Codex は `codex app-server` の JSON-RPC（`account/rateLimits/read`）、Antigravity は Antigravity CLI の `agy usage --json`。MCP・外部サーバー・非公開 API・ブラウザーの Cookie・認証トークンの読み取りは使わない。
- `claude -p /usage` は shell を介さず、ワークスペースの外を作業ディレクトリにして `--no-session-persistence --safe-mode` を付けて起動する。実行前に検証済みのバージョン以上であることを確かめ、実行後に result の `local_command: "usage"`・`num_turns: 0`・`total_cost_usd: 0` を確かめる。確かめられなければ自動更新を止め、手動更新まで再開しない。
- Antigravity は既定オフのままにし、利用者がオンにするまで `agy` を起動しない（第三者アプリからの定期取得を Google が認めているか明確でないため）。自動更新は、失敗や別のウィンドウの取得も含めて、マシン全体で前回から 5 分以上空ける。実行後に `command.name: "usage"`・`num_turns: 0`・`usage.total_tokens: 0` を確かめ、確かめられない出力や終わらなかった実行なら自動更新を止める。
- 更新のために AI へプロンプトを送らない（利用枠を消費する操作をしない）。
- 利用枠の取得は、既定では利用者が更新したときだけ行う（`aiUsagePanel.refreshMode` の既定は `manual`）。`manual` のときは、起動時や設定の変更時にも CLI を起動せず、取得後に `codex app-server` を残さない。
- 取得できない値を推測しない。不明は不明として表示し、リセット時刻を過ぎた枠を残量 100% とみなさない。
- プロンプト・会話・作業ディレクトリ・アカウント識別子（メールアドレス・アカウント ID）・トークンを保存もログ出力もしない。テレメトリーは持たない。
- Claude Code・Codex・Antigravity の設定ファイルは変更しない。実行する CLI のパスはユーザー設定と PATH からだけ決め、ワークスペース由来の設定から任意のコマンドを実行しない。

## コマンド

パッケージマネージャは pnpm。lint / formatter の設定はない。

```sh
pnpm build        # esbuild で dist/extension.js を出力
pnpm watch        # 監視ビルド
pnpm typecheck    # tsc --noEmit（src, test, scripts, esbuild.mjs。.mjs も checkJs で検査）と webview（src/webview、DOM の型）
pnpm test         # vitest run
pnpm exec vitest run test/packageJson.test.ts -t 'テスト名の一部'   # 単一テスト
pnpm package      # vsce で .vsix を作成（vscode:prepublish で production ビルドも行う）
pnpm screenshots  # images/ のアイコン（icon.svg → icon.png）と README のスクリーンショットを作り直す（headless Chromium）
```

バンドルの設定は [scripts/build-options.mjs](scripts/build-options.mjs) の `buildOptions` にある。npm の依存は esbuild でバンドルするので `devDependencies` に置き、vsix には `node_modules` を入れない（`--no-dependencies`）。

リリースの手順は [docs/releasing.md](docs/releasing.md) にある。

CI（[.github/workflows/ci.yml](.github/workflows/ci.yml)）は main への push と PR のたびに、ubuntu で `typecheck`・`test`・`package` を実行して .vsix を成果物としてアップロードし、Windows でも `test` を実行する。GitHub Release（タグ `vX.Y.Z`）を公開すると、タグ側の [release-trigger.yml](.github/workflows/release-trigger.yml) が main の [release.yml](.github/workflows/release.yml) を起動する。Marketplace には main 専用の Environment `marketplace` から Trusted Publishing（`vsce publish --oidc`）で公開する（公開用の vsce は `.github/vsce` の lockfile で固定する）。

動作確認は VS Code の F5（`.vscode/launch.json` の "Run Extension"）。ビルド後に拡張開発ホストが起動する。ログは出力パネルの「AI Usage Panel」に出る。

## テスト

vitest のテストは VS Code API を使わない純粋なモジュールだけを対象にする。VS Code API に依存する部分は薄く保ち、判定や整形のロジックは純粋な関数に分けてテストする。拡張ホストと webview の挙動は F5 で手動確認する。

## その他の注意

- `contributes` の文字列は `package.nls.json` / `package.nls.ja.json` にある。両方を更新すること（`test/packageJson.test.ts` が検査する）。
- ステータスバー・パネル・通知に出す文言は英語の原文を `vscode.l10n.t` に通し、日本語訳を `l10n/bundle.l10n.ja.json` に追加すること。webview 側の文言は拡張ホストで翻訳して渡す。
- `.vscodeignore` はホワイトリスト方式。実行時に必要なファイルを増やしたら追記すること。
- 利用者に見える変更は [CHANGELOG.md](CHANGELOG.md) の `Unreleased` に書く。
- CodeRabbit のレビュー言語は日本語（`.coderabbit.yaml`）。
