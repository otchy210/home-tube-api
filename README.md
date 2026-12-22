# home-tube-api

API Server for HomeTube.

## Repository overview

The project is a TypeScript/Node.js API server called **HomeTube API**. The entry point is `src/index.ts` which exports `ApiServer`. `npm start` runs `bin/home-tube-api` against the compiled files in `dist/`. Run `npm run build` after changing TypeScript sources.

Key constants such as the default port (`DEFAULT_API_PORT`) and directory names for metadata and thumbnails are defined in `src/const.ts`. The main class `ApiServer` sets up the HTTP server, parses command-line args, loads the app config, and registers all request handlers.

### Requirements

- Use Node.js 26 or newer. Development and testing use Node.js 26.15.1 (see `.nvmrc`) and npm 12.2.3.
- Install FFmpeg with `libx264` support. The server accepts a custom executable path via `ffmpeg` in the app config. Tests look for `ffmpeg` on `PATH`. The tested version is 9.1.
- `npm ci` installs TypeScript 6.0.3 and the other locked dependencies, including `@otchy/sim-doc-db` 0.12.0. It also runs the initial build via `prepare`.

### Video processing

Modules under `src/videos/` manage metadata, thumbnails, snapshots, and video conversions using FFmpeg. For example, `MetaManager` reads/writes `meta.json` files, then enqueues tasks for thumbnails, snapshots, and MP4 conversion as needed. `FFmpegWorker` provides a simple queue mechanism to process video tasks asynchronously. Managers for thumbnails, snapshots, and MP4 files derive from this base worker. `StorageMonitor` scans directories for video files to keep the `VideoCollection` in sync.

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

`src/videos/` 以下のモジュールでは、FFmpeg を使ったメタデータ管理、サムネイル生成、スナップショット、動画変換を扱います。たとえば `MetaManager` は `meta.json` を読み書きした後、サムネイル、スナップショット、MP4 変換のタスクをキューに追加します。`FFmpegWorker` はこれらの処理を非同期に実行する簡易キューを提供し、各マネージャはこのベースクラスを継承します。`StorageMonitor` はディレクトリを監視して `VideoCollection` と同期を保ちます。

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
