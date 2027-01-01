# Register videos and migrate a library in place

`home-tube-migrate` is a separate command. Starting HomeTube never migrates a library. You can move one storage root at a time to the new format and keep browsing the remaining roots read-only.

## Before you start

- Install the migration command with `npm install --global @otchy/home-tube-api@0.17.0`. Check `home-tube-migrate --help` before using it. Pair this API with HomeTube Web 0.12.x.
- Install Node.js 26 or later and FFmpeg with ffprobe. Both tools can be on your PATH, or use `--ffmpeg PATH` with a sibling ffprobe.
- **Stop HomeTube and other writers** before applying, resuming or rolling back. Pause external optimization, file synchronization and other changes to this root until verification finishes. Keep the storage mounted in the same location.
- Have a recoverable backup. Choose a new or empty private backup directory outside **all** watched folders. When there are videos to migrate, `--apply` creates missing parent directories and the backup directory after checking paths and available space. The tool saves independent, byte-checked copies of the affected videos and managed files there. Keep the entire directory for recovery on durable storage.
- The command works on a single directory and its descendants. Include `--config PATH` to check the selected directory against your other configured roots and check UUIDs across them. Supply a trusted configuration with accessible storage paths. Without a config, only the selected root is visible to the command. Avoid nested or aliased watched roots.
- An external optimizer can run first if **the directory and full filename stay the same**, including the extension. Check all outputs before a batch operation. If an extension will change, migrate first. Ensure the optimizer preserves the global `home_tube_video_id` tag and verify each result. HomeTube does not call the optimizer.

## Run from the home-tube-api repository

After the initial `npm ci`, use the local CLI directly. No global install or environment variables are needed. Pass paths after `--` and quote paths with spaces. Relative paths start at the repository root.

```sh
npm run migrate -- "/media/My Videos"
```

This previews one root without writing. Review the report below and stop all writers before applying. Choose a fresh backup location explicitly, on a volume with enough space and outside all watched folders.

```sh
npm run migrate -- "/media/My Videos" --apply --backup "/backups/videos-01"
```

All CLI options work here. For checks across roots, append `--config "$HOME/.home-tube-config.json"` to both commands. For recovery, use the same root and backup paths and replace `--apply` with `--resume` or `--rollback`. Run `npm run migrate -- --help` for usage.

## Preview and apply

```sh
home-tube-migrate ./library --dry-run
home-tube-migrate ./library --apply --backup ./backups/run-01
```

The preview is the default. It writes nothing. Review the listed videos and the planned removal count (`conversions`), bytes (`reclaimBytes`), backup size (`backupBytes`) and peak staging estimate (`stagingBytes`). Leave additional space for temporary files, metadata, container overhead and filesystem allocation. Applying scans again. It can migrate eligible videos while leaving others on hold. Check `held` and the per-file reports even if the command succeeds.

For each eligible video the tool uses its legacy folder, `.home-tube/<MD5 of the NFC filename including extension>/`, under the same parent. A name reused for a different recording can make the old association ambiguous. Resolve any such changes yourself before applying. The tool cannot recover provenance from a filename alone.

1. Save the planned ID and back up the video and metadata. Reuse a unique valid embedded UUID if present. Otherwise add a UUID v4 to the file-level tags by remuxing without re-encoding. The original name and location stay the same.
2. Verify the result before replacing the video. MP4, M4V, MOV and MKV are candidates. A file is held if the tool cannot safely preserve its streams and metadata. Resolve operational failures before resuming.
3. Rename the managed folder to `.home-tube/<UUID>/`. Keep ratings, tags, custom attributes, the selected image and previews. Remove only the top-level `mp4` property. Regenerate `meta.json` from the resulting video even when the old JSON is missing or stale.
4. After successful verification, remove the old generated `converted.mp4` directly inside that managed folder. This never selects a library video by its filename. Repeating a completed migration skips migrated videos.

The application serves the library video itself. Check browser support for your originals. After restarting, check the number of videos, ratings, tags, images and playback. Save new bookmarks. Old path-based links are retired because a path can be reused.

## New videos and copies

Files without an ID or a matching legacy folder stay read-only until explicitly registered. Use the exact **root-relative** path to select one new file. Preview by omitting `--apply`.

```sh
home-tube-migrate ./library --register trips/new.mp4 --apply --backup ./backups/run-02
```

If you copied an already tagged video and want it to become an independent recording, use `--split` **only on the copy**. This assigns a fresh UUID to the selected file. The command preserves the copy's local UUID folder under the new ID, duplicates a folder shared by sibling videos or starts a new folder when only the video was copied. An original stored elsewhere keeps its ID.

```sh
home-tube-migrate ./library --split trips/copy.mp4 --apply --backup ./backups/run-03
```

For an external move, bring the matching UUID folder to the new parent along with the video. Never merge conflicting folders. For a whole library transfer, copy the hidden folders too and avoid simultaneously indexing the source and the copy. Missing tags, malformed IDs, duplicate IDs and unpaired managed folders require inspection. Recover a lost tag or folder from a verified backup before registering anything anew.

## Interruption and recovery

Leave the root marker `.home-tube/migration.json`, the backup and its journals intact. Use the **same root and backup directory** as before. Repeat any `--config` or `--ffmpeg` options. The command reads the saved plan, verifies the files and continues with the same IDs.

```sh
home-tube-migrate ./library --resume --backup ./backups/run-01
home-tube-migrate ./library --rollback --backup ./backups/run-01
```

Choose one operation. Rollback can also restore a completed migration. It restores the original video and managed contents, including the former conversion and status. Run `--rollback` again to continue an interrupted rollback. Later edits, regenerated files, renamed folders or changed backup files can block automatic restore. Preserve both versions and inspect the reported path before proceeding. Do not bypass a conflict by deleting the marker. Keep backups until verification is complete and you no longer need to roll back.

If a crash happens before the first video changes, check the original backup directory. With a complete `plan.json`, use `--resume` and the original configuration. A crash before publishing that plan leaves no active marker for this run. If neither a plan nor a root marker exists, leave the abandoned backup intact and use `--apply` with a new empty destination after previewing again. A stale lock from the same machine is ignored once the owner process no longer exists. If ownership cannot be checked, inspect it on the original machine before recovery. Do not edit the journal or force ownership.

On resume, a newly detected duplicate UUID, a second matching folder elsewhere or a filename normalization collision blocks further changes. Check the affected paths against the backup. Move only the verified extra copy out of the watched folders before retrying. If the correct association is uncertain, preserve both versions for manual recovery. A split with unreadable siblings and a rollback following edits to shared data are also blocked to protect the original.
