# HomeTube API Reference

This document describes the HTTP endpoints exposed by the HomeTube API server.
All responses are JSON unless otherwise noted. Many endpoints require a video
`key` parameter which can be obtained from search results.

Search results (`values`) and details include `key` and `readOnly`. Pass the exact key once. A registered video's key is `v1.<UUID>` and remains valid across moves and renames. A `legacy.<UUID>` key is temporary and can expire after a rescan or restart. Save a new bookmark after [migration](MIGRATION.md). Path-based bookmarks are retired. An unknown, expired or ambiguous key returns 404. Edits to read-only videos return 403. Library requests wait for the initial scan. Configuration and status remain available.

The API no longer exposes conversion endpoints, jobs or the `mp4` field. Media responses use `Cache-Control: no-store`.

## Endpoints

### GET `/appConfig`
Return the current application configuration.

Response body: `AppConfig`

### POST `/appConfig`
Update the application configuration. The request body must be a partial
`AppConfig` object. On success the updated configuration is returned. Validation
errors are returned as an array when inputs are invalid.

### GET `/search`
Search videos. When no query parameters are provided all indexed videos are
returned. Supported parameters:

- `names`: string to search in file path tokens
- `length`: one of `moment`, `short`, `middle`, `long`, `movie`
- `size`: one of `sd`, `hd`, `fhd`, `4k`, `8k`
- `stars`: number 1-5
- `tags`: comma separated tags

Response body: array of `VideoDocument`.

### GET `/details`
Get metadata and properties for a single video.
Required query parameter: `key`.

Response body: `VideoDetails`.

### POST `/properties`
Update stars or tags of a video.
Query parameter `key` must be specified and request body should contain any of
`stars` or `tags` fields. The updated properties are returned.
Use an integer from 1 to 5 for `stars`, an array of strings for `tags`, or `null`
to clear either field. Invalid edits and attempts to set `mp4` return 400.

### POST `/rename`
Rename a file. Requires `key` and `name` query parameters.
Use a visible file name with a supported video extension, without directory components.
The response returns the updated `VideoValues` of the renamed file.

### POST `/move`
Move a file to another location. Requires `key` and `dest` query parameters.
Associated metadata in the `.home-tube` folder is moved as well.
The response returns the updated `VideoValues` of the moved file.

Rename and move return the **same key** with the updated path and name.
A conflicting destination, a scan or active processing returns 409.
A read-only or unverified destination returns 403.
Choose another destination or wait for processing to finish. Both operations
require hard links on the same filesystem. Check the server log on a 500
response. If rollback failed, preserve both paths and their `.home-tube`
directories before inspecting the files.

### GET `/video`
Stream the original video for `key`. Byte ranges are supported.

### GET `/thumbnails`
Return a thumbnails image. Requires `key` and `minute` parameters where `minute`
represents the start minute of the thumbnails. The response is a static JPEG
file. Missing images return 404.

### GET `/snapshot`
Retrieve a snapshot image. Requires `key` parameter. If no snapshot exists a
`no-snapshot.png` file is returned.

### POST `/snapshot`
Update the snapshot image for a video. Requires `key` parameter and body
`{ dataURL: string }` containing a base64 encoded PNG image. Returns `true` only after the image is
saved. A concurrent snapshot write returns 409. A failed save returns 500.

### GET `/allTags`
Return all tags with counts.

### GET `/serverStatus`
Return status of workers and storages.

Response body: `ServerStatus`.

### GET `/folders`
List move destinations in fully migrated, writable, nonempty roots. `.home-tube` directories are
ignored.

Response body: array of `Folder` objects.

---

# HomeTube API リファレンス (日本語)

このドキュメントでは HomeTube API サーバーが公開している HTTP エンドポイントを説明します。
レスポンスは特別な記載がない限り JSON を返します。多くのエンドポイントでは検索結果から取得できる `key` パラメータが必要です。

検索結果の `values` と詳細に `key` と `readOnly` を返します。取得したキーをそのまま 1 回だけ指定します。登録済みの `v1.<UUID>` は改名・移動後も変わりません。`legacy.<UUID>` は再走査・再起動で失効し得る一時キーです。旧パス由来のリンクは廃止しました。[移行](MIGRATION.md)後にリンクを保存し直してください。不明・失効・重複したキーは 404、読み取り専用の動画に対する変更は 403 を返します。初回走査中も設定と状態は取得できます。動画の要求は走査の完了を待ちます。

変換 API・変換ジョブ・応答の `mp4` は廃止しました。動画と画像は `Cache-Control: no-store` で配信します。

## エンドポイント

### GET `/appConfig`
現在のアプリケーション設定を返します。

レスポンスボディ: `AppConfig`

### POST `/appConfig`
アプリケーション設定を更新します。リクエストボディには部分的な `AppConfig` オブジェクトを指定します。成功すると更新された設定を返します。入力が不正な場合はバリデーションエラーが配列で返されます。

### GET `/search`
動画を検索します。クエリパラメータを指定しない場合、すべての動画が返されます。利用可能なパラメータ:

- `names`: パスのトークンに対して検索する文字列
- `length`: `moment`, `short`, `middle`, `long`, `movie` のいずれか
- `size`: `sd`, `hd`, `fhd`, `4k`, `8k` のいずれか
- `stars`: 1-5 の数字
- `tags`: カンマ区切りのタグ

レスポンスボディ: `VideoDocument` の配列

### GET `/details`
単一の動画のメタデータとプロパティを取得します。
必須クエリパラメータ: `key`

レスポンスボディ: `VideoDetails`

### POST `/properties`
動画の star やタグを更新します。
`key` クエリパラメータを指定し、リクエストボディに `stars` または `tags` を含めます。更新後のプロパティが返されます。
`stars` は 1〜5 の整数、`tags` は文字列の配列です。各項目を消すときは `null` を指定します。不正な値や `mp4` の指定には 400 を返します。

### POST `/rename`
ファイル名を変更します。`key` と `name` クエリパラメータが必要です。
`name` には対応する動画拡張子を含むファイル名を指定します。隠しファイル名やディレクトリの指定はできません。
レスポンスとして変更後の `VideoValues` が返されます。

### POST `/move`
ファイルを別の場所へ移動します。`key` と `dest` クエリパラメータが必要です。
動画ファイルとともに `.home-tube` フォルダ内のメタデータも移動されます。
レスポンスとして移動後の `VideoValues` が返されます。

改名・移動は成功時に同じキーと更新後のパス・名前を返します。移動先の衝突、走査中、動画の処理中は 409、読み取り専用または状態を確認できない移動先は 403 を返します。別の移動先を選ぶか、処理の完了を待ってください。
両方の操作に、同一ファイルシステム内でハードリンクを作れる環境が必要です。500 が返ったらサーバーログを確認してください。切り戻しにも失敗した場合は、両方の動画と各 `.home-tube` ディレクトリを保全してから内容を確認します。

### GET `/video`
`key` の動画原本を配信します。バイト単位の Range 要求に対応します。

### GET `/thumbnails`
サムネイル画像を返します。`key` と `minute` パラメータが必要で、`minute` はサムネイルの開始分を表します。レスポンスはJPEG 画像です。画像がない場合は 404 を返します。

### GET `/snapshot`
スナップショット画像を取得します。`key` パラメータが必要です。スナップショットが存在しない場合は `no-snapshot.png` が返されます。

### POST `/snapshot`
動画のスナップショットを更新します。`key` パラメータと、base64 でエンコードされた PNG 画像を含む `{ dataURL: string }` をボディに指定します。画像の保存が完了すると `true` を返します。代表画像の保存処理が競合した場合は 409、保存失敗時は 500 を返します。

### GET `/allTags`
タグの一覧とそれぞれの件数を返します。

### GET `/serverStatus`
ワーカーとストレージの状態を返します。

レスポンスボディ: `ServerStatus`

### GET `/folders`
全動画が移行済みで書き込み可能な空でないルートの移動先候補を返します。`.home-tube` ディレクトリは除外されます。

レスポンスボディ: `Folder` の配列
