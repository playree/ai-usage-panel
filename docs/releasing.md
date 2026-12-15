# リリース手順

拡張機能は VS Code Marketplace（publisher `playree`）にだけ出す（Open VSX には出さない）。バージョンは package.json の `version`、GitHub Release のタグは `vX.Y.Z`。

1. package.json の `version` を上げ、CHANGELOG.md の `Unreleased` をそのバージョン（`## X.Y.Z`）にして、PR で main に入れる。main の `version` と CHANGELOG がすでに出すバージョンになっているとき（初回の 0.1.0 など）は、この手順は済んでいるので 2 から始める。
   - README の画像（`images/icon.png`・`images/screenshot.png`・`images/screenshot.ja.png`）は `pnpm screenshots` で作り直せる（表示を変えたとき）。Playwright の Chromium（`pnpm exec playwright-core install chromium`）か `$CHROME_PATH` の Chrome と、日本語のフォント（Noto Sans CJK JP）が要る。
2. main から GitHub Release（タグ `vX.Y.Z`、タイトルも `vX.Y.Z`、ノートは CHANGELOG のそのバージョンの内容）を作る。
3. タグを checkout した変更のない作業ツリーで .vsix を作る（Release と同じコミットにするため）。作業ツリーはリポジトリの外に置く（中に置くと、元の作業ツリーの `pnpm test` がそのテストも集めてしまう）。

   ```sh
   git fetch --tags
   git worktree add --detach ../ai-usage-panel-release vX.Y.Z
   cd ../ai-usage-panel-release
   pnpm install --frozen-lockfile
   pnpm package        # ai-usage-panel-X.Y.Z.vsix（vscode:prepublish で production ビルドも行う）
   ```

4. 公開の前に、作った .vsix をローカルにインストールして動作を確かめる（`code --install-extension ai-usage-panel-X.Y.Z.vsix` の後にウィンドウを再読み込み）。Claude Code をパネルで使っている状態でも、Claude と Codex の値がパネルとステータスバーに表示されることを見る。
5. Marketplace の管理画面（https://marketplace.visualstudio.com/manage/publishers/playree ）から .vsix をアップロードして公開する。`vsce publish` と PAT は使わない。
   - 公開後、Marketplace からインストールできることを確かめる。
6. 元のリポジトリに戻って作業ツリーを片付ける（`git worktree remove ../ai-usage-panel-release`）。

## 補足

- Marketplace は GitHub Actions からの [Trusted Publishing](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing) に対応している。自動公開へ切り替えるときは、publisher `playree` にこのリポジトリ用のポリシーを設定し、Release を契機に `vsce publish --oidc` を実行するワークフローを整備する。
- 実行時の依存はなく（`src` は Node.js の組み込みモジュールと `vscode` だけを使う）、npm の依存はすべて `devDependencies` にある。npm のパッケージをバンドルするようになったら、そのライセンスを ThirdPartyNotices.txt にまとめ、`.vscodeignore` に追加して .vsix に含める。
- .vsix に入るファイルは `.vscodeignore`（ホワイトリスト）で決まる。`npx @vscode/vsce ls --no-dependencies` で一覧を確かめられる。
