# home-tube-api

API Server for HomeTube.

Use API 0.17.x with HomeTube Web 0.12.x. Configuration validation errors now return HTTP 400. Video summaries expose the duration category as `lengthTag`, and details report playback seconds in `length` when available. See the [API reference](https://github.com/otchy210/home-tube-api/blob/main/API.md). Older libraries open read-only. To install the separate migration command, run `npm install --global @otchy/home-tube-api@0.17.0` and read the [migration and recovery guide](MIGRATION.md) before making changes.

## Repository overview

The project is a TypeScript/Node.js API server called **HomeTube API**. The entry point is `src/index.ts` which exports `ApiServer`. `npm start` runs `bin/home-tube-api` against the compiled files in `dist/`. Run `npm run build` after changing TypeScript sources.

Key constants such as the default port (`DEFAULT_API_PORT`) and directory names for metadata and thumbnails are defined in `src/const.ts`. The main class `ApiServer` sets up the HTTP server, parses command-line args, loads the app config, and registers all request handlers.

### Requirements

- Use Node.js 26 or newer. Development and testing use Node.js 26.15.1 (see `.nvmrc`) and npm 12.2.3.
- Install FFmpeg with `libx264` support. The server accepts a custom executable path via `ffmpeg` in the app config. Tests look for `ffmpeg` on `PATH`. The tested version is 9.1.
- `npm ci` installs TypeScript 6.0.3 and the other locked dependencies, including `@otchy/sim-doc-db` 0.12.0. It also runs the initial build via `prepare`.

### Video processing

Install both `ffmpeg` and `ffprobe`. HomeTube reads the file-level `home_tube_video_id` and matches it to the sibling `.home-tube/<UUID>/` directory. It indexes all enabled roots together at startup and scans every ten minutes. Missing, duplicate or conflicting identities are never repaired automatically. The in-memory index can be rebuilt from the directory tree. Preserve hidden directories when moving a library.

Libraries in the old format and unregistered videos are read-only. HomeTube serves the original video and uses FFmpeg to create previews and snapshots only for writable, registered videos. It does not transcode videos. Use a compatible web app and read the [offline migration and recovery guide](MIGRATION.md) before running `home-tube-migrate`. The default is a read-only preview.

### Configuration and utilities

Application configuration is stored in a JSON file (default `~/.home-tube-config.json`). Helper functions for loading, saving, and validating this configuration live in `src/utils/AppConfigUtils.ts`. The server parses command-line arguments such as `--port` and `--appConfig` using `yargs` in `src/utils/ApiServerUtils.ts`. General utilities are under `src/utils/`.

### Tests and hooks

Use fictional paths, folder names and file names in examples, tests and snapshots. Before pushing to this public repository, check every outgoing commit for local data, including usernames, machine names and private network addresses. Keep local configuration, logs and credentials out of Git.

`npm test` type-checks the sources and tests, then runs Jest with `ts-jest`. The test runner enables Node’s experimental VM modules to load `yargs` 18. Preconfigured Git hooks enforce code quality:

- `.githooks/pre-commit` runs ESLint (`npm run lint`) before committing.
- `.githooks/pre-push` runs the Jest test suite before pushing.

Enable these hooks by running:

```bash
$ git config --local core.hooksPath .githooks
```

### Suggested next steps

1. **Install dependencies and build**
   ```bash
   npm ci
   ```
2. **Run linting and tests**
   ```bash
   npm run lint
   npm test
   ```
3. **Explore HTTP endpoints** by reading `src/handlers/` and the tests under `src/**/*.test.ts`.
4. **Configuration** details can be found in `src/utils/AppConfigUtils.ts`.
5. **Video processing workflow** is implemented under `src/videos/`.

## リポジトリ概要 (日本語)

このプロジェクトは TypeScript/Node.js 製の API サーバー **HomeTube API** です。エントリーポイントは `src/index.ts` で `ApiServer` をエクスポートしています。`npm start` は `bin/home-tube-api` から `dist/` のビルド済みファイルを読み込んでサーバーを起動します。TypeScript ソースを変更したら `npm run build` で再ビルドしてください。

`src/const.ts` には、デフォルトポート (`DEFAULT_API_PORT`) やメタデータ・サムネイルのディレクトリ名など、重要な定数が定義されています。メインクラス `ApiServer` は HTTP サーバーの設定、コマンドライン引数の解析、アプリ設定の読み込み、各種リクエストハンドラの登録を行います。

### 動作環境

- Node.js 26 以上が必要です。開発・検証には Node.js 26.15.1（`.nvmrc` 参照）と npm 12.2.3 を使用します。
- `libx264` が使える FFmpeg をインストールしてください。サーバーはアプリ設定の `ffmpeg` で実行ファイルのパスを指定できます。テストでは `PATH` から `ffmpeg` を検索します。検証したバージョンは 9.1 です。
- `npm ci` で TypeScript 6.0.3、`@otchy/sim-doc-db` 0.12.0 を含む依存パッケージがロックファイルに従ってインストールされ、`prepare` で初回ビルドも実行されます。

### 動画処理

API 0.17 系は Web 0.12 系と組み合わせてください。設定の検証エラーには HTTP 400 を返します。長さの区分は `lengthTag`、解析済みの動画の再生秒数は詳細の `length` で取得できます。詳しくは [API リファレンス](https://github.com/otchy210/home-tube-api/blob/main/API.md)を参照してください。移行コマンドは `npm install --global @otchy/home-tube-api@0.17.0` で導入できます。まず `home-tube-migrate --help` で使い方を確認してください。

`ffmpeg` と `ffprobe` をインストールしてください。HomeTube は動画全体の `home_tube_video_id` と同じ親にある `.home-tube/<UUID>/` を対応付けます。起動時と 10 分ごとに有効なルートをまとめて走査し、メモリ上に索引を作ります。重複・欠落・競合は自動修復しません。ライブラリのコピー時には隠しフォルダを含めてください。

旧形式と未登録の動画は読み取り専用です。再生には原本を使います。FFmpeg でプレビューや代表画像を作成するのは書き込み可能な登録済み動画だけです。動画変換機能は廃止しました。永続 ID 対応版の Web を使用し、編集を有効にする場合は [移行と復旧の手順](MIGRATION.md)を確認してから、HomeTube を停止して別コマンド `home-tube-migrate` を実行します。既定では変更予定の確認だけを行います。

### 設定とユーティリティ

アプリの設定は JSON ファイル（デフォルトは `~/.home-tube-config.json`）に保存されます。設定の読み込み・保存・バリデーションを行うヘルパー関数は `src/utils/AppConfigUtils.ts` にあります。サーバーは `src/utils/ApiServerUtils.ts` で `yargs` を用いて `--port` や `--appConfig` などのコマンドライン引数を解析します。その他のパス操作やログ出力などのユーティリティは `src/utils/` にまとめられています。

### テストとフック

サンプル、テスト、スナップショットのパスやフォルダ名、ファイル名には架空の値を使ってください。公開リポジトリに push する前に、送信対象の全コミットにユーザー名、端末名、プライベートネットワークのアドレスなど、ローカル固有の情報が含まれていないことを確認してください。手元の設定、ログ、認証情報は Git に含めないでください。

`npm test` はソースとテストの型チェック後、Jest（ts-jest）を実行します。テスト時には `yargs` 18 を読み込むため、Node.js の実験的機能である VM モジュールを有効にしています。Git フックによりコード品質が保たれます。

- `.githooks/pre-commit` で ESLint (`npm run lint`) が実行されます
- `.githooks/pre-push` で Jest テストスイートが実行されます

以下のコマンドでフックを有効化できます。

```bash
$ git config --local core.hooksPath .githooks
```

### 新規参加者へのステップ

1. **依存関係のインストールとビルド**
   ```bash
   npm ci
   ```
2. **リントチェックとテストの実行**
   ```bash
   npm run lint
   npm test
   ```
3. **HTTP エンドポイントの構造** は `src/handlers/` や `src/**/*.test.ts` を見て理解しましょう
4. **設定ファイル** の構造は `src/utils/AppConfigUtils.ts` を参照しましょう
5. **動画処理のワークフロー** は `src/videos/` を読んで把握してください
