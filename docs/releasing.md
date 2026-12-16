# リリース手順

拡張機能は VS Code Marketplace（publisher `playree`）にだけ出す（Open VSX には出さない）。バージョンは package.json の `version`、GitHub Release のタグは `vX.Y.Z`。

## 初回の自動公開前に行う設定

1. GitHub のリポジトリ設定の Environments で `marketplace` を作る。Deployment branches and tags を `Selected branches and tags` にし、種類 `Branch`、名前 `main` のルールだけを追加する。
2. Marketplace の管理画面でパブリッシャー `playree` の Trusted Publishing を開き、リポジトリ `playree/ai-usage-panel`、ワークフロー `release.yml`、Environment `marketplace` を登録する。Environment が空欄のポリシーを登録済みなら、そのポリシーにも `marketplace` を指定する。

## 自動公開

1. package.json の `version` を上げ、CHANGELOG.md の `Unreleased` をそのバージョン（`## X.Y.Z`）にして、PR で main に入れる。
   - README の画像（`images/icon.png`・`images/screenshot.png`・`images/screenshot.ja.png`）は `pnpm screenshots` で作り直せる（表示を変えたとき）。Playwright の Chromium（`pnpm exec playwright-core install chromium`）か `$CHROME_PATH` の Chrome と、日本語のフォント（Noto Sans CJK JP）が要る。
   - 表示や CLI の呼び出しに関わる変更を含むときは、Release を作る前に、main で `pnpm package` した .vsix をローカルにインストールして動作を確かめる（`code --install-extension ai-usage-panel-X.Y.Z.vsix` の後にウィンドウを再読み込み）。Claude Code をパネルで使っている状態でも、Claude と Codex の値がパネルとステータスバーに表示されることを見る。
2. main から GitHub Release（タグ `vX.Y.Z`、タイトルも `vX.Y.Z`、ノートは CHANGELOG のそのバージョンの内容）を作る。タグが指す main のコミットに `release-trigger.yml` があり、main の先端に `release.yml` があることを確かめる。
   - Release を公開すると、タグ側の [`release-trigger.yml`](../.github/workflows/release-trigger.yml) が main の [`release.yml`](../.github/workflows/release.yml) を起動する。
   - `validate-release` ジョブが、安定版の Release が公開済みで、タグのコミットがイベントの SHA と一致して main にあり、タグと `version` が一致することを確かめる。
   - `vsix` ジョブが検証済みのコミットで `pnpm typecheck`・`pnpm test`・`pnpm package` を行い、.vsix を作る。`marketplace-tool` ジョブは `release.yml` と同じ main のコミットから公開用の vsce を用意する。`marketplace-publish` ジョブはこの 2 つの成果物を受け取り、Environment `marketplace` から公開する。公開の直前に Release とタグを読み直し、安定版として公開されていなければ公開を飛ばし、タグが検証したコミットを指していなければ失敗にする（検証の後に Release をプレリリースに戻したときや、このジョブだけを再実行したときに備える）。`id-token: write` は公開ジョブだけに付ける。
   - Marketplace の Trusted Publishing（`vsce publish --oidc`）で公開するので、PAT は使わない。`marketplace-tool` は [.github/vsce/](../.github/vsce/package.json) の `package-lock.json` で依存まで固定した vsce を `npm ci --ignore-scripts` で入れる（`--oidc` は 4.1.0 以降。.vsix を作る vsce は devDependencies のもの）。公開用の vsce を上げるときは `.github/vsce` で `npm install --ignore-scripts @vscode/vsce@<バージョン> --save-exact` を実行してコミットする。
   - GitHub Release がプレリリースに指定されている場合や、タグに SemVer のプレリリース接尾辞（`-rc.1` など）がある場合は公開を飛ばす。
   - Marketplace への自動公開は、GitHub Release を初めて公開する際に実行する。公開済みの `vX.Y.Z` の Release をプレリリースから安定版に変更した場合は、下の「CI から公開できないとき」の手順で公開する。
   - そのバージョンが Marketplace にすでにあれば公開を飛ばす（`--skip-duplicate`）。
   - 失敗したジョブを成果物の保存期間（1 日）より後に再実行するときは、ワークフロー全体を再実行する。
3. 公開後、Marketplace からインストールできること、Claude と Codex の値がパネルとステータスバーに表示されることを確かめる。

## CI から公開できないとき

タグを checkout した変更のない作業ツリーで .vsix を作り（Release と同じコミットにするため）、Marketplace の管理画面からアップロードする。作業ツリーはリポジトリの外に置く（中に置くと、元の作業ツリーの `pnpm test` がそのテストも集めてしまう）。

```sh
git fetch --tags
git worktree add --detach ../ai-usage-panel-release vX.Y.Z
cd ../ai-usage-panel-release
pnpm install --frozen-lockfile
pnpm package        # ai-usage-panel-X.Y.Z.vsix（vscode:prepublish で production ビルドも行う）
```

1. 作った .vsix をローカルにインストールして動作を確かめる（「自動公開」の 1 と同じ）。
2. Marketplace の管理画面（https://marketplace.visualstudio.com/manage/publishers/playree ）から .vsix をアップロードして公開する。
3. 元のリポジトリに戻って作業ツリーを片付ける（`git worktree remove ../ai-usage-panel-release`）。

## 補足

- 実行時の依存はなく（`src` は Node.js の組み込みモジュールと `vscode` だけを使う）、npm の依存はすべて `devDependencies` にある。npm のパッケージをバンドルするようになったら、そのライセンスを ThirdPartyNotices.txt にまとめ、`.vscodeignore` に追加して .vsix に含める。
- .vsix に入るファイルは `.vscodeignore`（ホワイトリスト）で決まる。`npx @vscode/vsce ls --no-dependencies` で一覧を確かめられる。
