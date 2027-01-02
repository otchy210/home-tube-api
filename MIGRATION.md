# Register videos and migrate a library in place

`home-tube-migrate` is a separate command. Starting HomeTube never migrates a library. You can move one storage root at a time to the new format and keep browsing the remaining roots read-only.

## Before you start

- Install the migration command with `npm install --global @otchy/home-tube-api@0.18.0` or use the repository command below. Check `home-tube-migrate --help` for the rollback preview option. Pair this API with HomeTube Web 0.12.x.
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

This previews one root without changing the library or backup. Review the warnings and report below and stop all writers before applying. Choose a fresh backup location explicitly, on a volume with enough space and outside all watched folders.

```sh
npm run migrate -- "/media/My Videos" --apply --backup "/backups/videos-01"
```

All CLI options work here. For checks across roots, append `--config "$HOME/.home-tube-config.json"` to both commands. For recovery, use the same root and backup paths and replace `--apply` with `--resume` or `--rollback`. To preview a rollback, use `--rollback --dry-run` together. Run `npm run migrate -- --help` for usage.

## Preview and apply

```sh
home-tube-migrate ./library --dry-run
home-tube-migrate ./library --apply --backup ./backups/run-01
```

Omitting the mode runs the same checks as `--dry-run`. For each video that needs a new ID, the preview runs the selected tag editor and checks the result. It repeats the edit with the same trial ID to test whether it could verify the video after a change to its file status time (`ctime`). It also checks the source and managed files again after the trials. It cannot predict changes by other processes or reproduce every behavior of the destination filesystem.

Allow time for two passes and space for two copies of the largest video in the OS temporary directory. Use a private, unsynced temporary location outside the watched folders and backup. The command removes its trial files after each video, including on a failed check.

Warnings go to standard error. The JSON report on standard output includes a relative path for each item.

- A `held` item includes a `reason`. The original stays in place when a safe edit cannot be verified. If the preview itself failed, fix the reported problem before applying. Operational errors such as a missing FFmpeg executable can interrupt an actual migration.
  For MP4 and MOV, a message such as `Unsupported or malformed movie metadata: moov/udta/meta/hdlr expected mdir without keys, found mdta` identifies the structure that prevented the UUID edit. The video may still play normally. The same check reports the same reason during application.
- A `ready` item with a `warning` passed the initial edit but may be difficult to recover if its attributes change. Inspect the warning and pause other writers.
- `conversions` and `reclaimBytes` count removals for ready videos. The estimates for `backupBytes` and `stagingBytes` include candidates that failed trial editing because application backs them up before attempting the edit. Leave additional space for filesystem and container overhead.

Applying scans again. Check `held` and the per-file reports even if the command succeeds.

For each eligible video the tool uses its legacy folder, `.home-tube/<MD5 of the NFC filename including extension>/`, under the same parent. A name reused for a different recording can make the old association ambiguous. Resolve any such changes yourself before applying. The tool cannot recover provenance from a filename alone.

1. Save the planned ID and back up the video and metadata. Reuse a unique valid embedded UUID if present. Otherwise add a UUID v4 to the file-level tags of a staged copy. The original name and location stay the same.
2. Verify the result before replacing the video. Compare the new ID, other tags, chapters, track properties, duration and stream checksums using ffprobe and FFmpeg. Resolve operational failures before resuming.
3. Rename the managed folder to `.home-tube/<UUID>/`. Keep ratings, tags, custom attributes, the selected image and previews. Remove only the top-level `mp4` property. Regenerate `meta.json` from the resulting video even when the old JSON is missing or stale.
4. After successful verification, remove the old generated `converted.mp4` directly inside that managed folder. This never selects a library video by its filename. Repeating a completed migration skips migrated videos.

The application serves the library video itself. Check browser support for your originals. After restarting, check the number of videos, ratings, tags, images and playback. Save new bookmarks. Old path-based links are retired because a path can be reused.

## Container support

- MP4 uses `music-metadata`. MOV uses `@dantheman827/taglib-ts` to encode the new item separately from existing QuickTime tags and artwork. Both keep the media data intact and adjust the movie atom sizes and chunk offsets when necessary. Existing indexed metadata keeps its key numbering. The editor checks the staged bytes against the permitted edit before publication.
- WebM uses `@dantheman827/taglib-ts` in `AvoidInsert` mode. Existing tag data is preserved. Clusters and cues keep their original positions. The editor verifies the segment layout and seek index after the edit.
- These editors hold unsupported layouts without falling back to a remux. Examples include fragmented MP4, multiple media data atoms, a movie atom larger than 64 MiB, offsets that need a wider table, and WebM with an inconsistent index or a metadata area over 16 MiB.
- M4V and MKV retain their FFmpeg stream-copy workflow. AVI and WMV are held.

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

## Preview a rollback

Run this check against the **same root and backup directory** used for the migration. Repeat any `--config` or `--ffmpeg` options. Omitting `--dry-run` starts the actual rollback.

```sh
npm run migrate -- "/media/My Videos" --rollback --dry-run --backup "/backups/videos-01"
```

The preview reads the plan, resolves interrupted steps in memory and checks every entry. It leaves the library, backup, marker, locks and journals unchanged. A video with a changed `ctime` may require temporary space outside the library and backup to recreate the tagged copy.

Check `canRollback` in the JSON report. A successful scan can report conflicts even when the command exits successfully. Each entry in `reports` includes the root-relative video path.

- `ready` means the entry passed the checks and needs restoration.
- `blocked` means the command detected a conflict. Read the entry's `reason` or the warning on standard error. Inspect every blocked entry before attempting rollback.
- `unchanged` means the entry was held, never migrated or already restored. A plan with `planStatus: "restored"` and no marker has no remaining work.

`canRollback` is true when the scan finds no blockers. A missing or mismatched plan, a conflicting migration marker or another running migration prevents the scan and produces an error on standard error. The preview checks write access and estimates staging space in rollback order, including restored conversions on each volume. It reserves no space and takes no locks. Filesystem overhead and changes after inspection can still affect the real rollback, which repeats the integrity checks.

## Interruption and recovery

Leave the root marker `.home-tube/migration.json`, the backup and its journals intact. Use the **same root and backup directory** as before. Repeat any `--config` or `--ffmpeg` options. The command reads the saved plan, verifies the files and continues with the same IDs. A new preview or application is blocked while the marker exists.

```sh
home-tube-migrate ./library --resume --backup ./backups/run-01
home-tube-migrate ./library --rollback --backup ./backups/run-01
```

During application, resume or rollback, an attribute update can change only the video's `ctime`. With an established, unchanged backup, the command verifies every byte before accepting the new time. For a replaced video it recreates the tagged file in temporary storage from the backup with the recorded UUID and editor. Videos already replaced by older releases are reconstructed using FFmpeg. For an unmodified original it compares directly with the backup. Recovery also verifies a replacement interrupted before its first `ctime` was recorded. The comparison never replaces the live video. Use the same FFmpeg build when possible.

Rollback also checks managed files when only their `ctime` differs. It compares images, previews, untouched files and files already restored against the backup. For JSON rewritten by the migration, it reproduces the exact bytes expected at the recorded step. It derives `properties.json` from the original properties with the obsolete top-level `mp4` flag removed and `meta.json` from the verified video. Even a formatting change counts as an edit. Application and resume still reject later changes to managed files.

Attribute updates can continue while the command rebuilds the comparison copy. All files must have a stable `ctime` for one complete comparison. If only `ctime` changes during a pass, the command checks the affected files again, up to three passes in total. A byte mismatch, a change to file identity, size, modification time or directory contents, any change to a backup file, or failure to obtain a stable comparison stops the run. For a completed migration, rollback checks all entries before creating the root marker and checks each entry again before restoring it. New ratings, tags or previews can therefore block rollback to protect those edits.

Resume continues the saved plan. To retry held files after upgrading, finish any interrupted run, preview the library again and use a new empty backup directory for the next application. Keep the previous backup.

Choose one operation. Rollback restores the original video and managed contents, including the former conversion and status. Run `--rollback` again to continue an interrupted rollback. On conflict, preserve both versions and inspect the reported path. Do not bypass a conflict by deleting the marker.

After a run is complete, verify playback, ratings, tags and images. Once you no longer need the original files or rollback, you can manually delete that run's backup directory. HomeTube reads the library and its `.home-tube` folders independently of the backup. Keep those live folders in place.

If a crash happens before the first video changes, check the original backup directory. With a complete `plan.json`, use `--resume` and the original configuration. A crash before publishing that plan leaves no active marker for this run. If neither a plan nor a root marker exists, leave the abandoned backup intact and use `--apply` with a new empty destination after previewing again. A stale lock from the same machine is ignored once the owner process no longer exists. If ownership cannot be checked, inspect it on the original machine before recovery. Do not edit the journal or force ownership.

On resume, a newly detected duplicate UUID, a second matching folder elsewhere or a filename normalization collision blocks further changes. Check the affected paths against the backup. Move only the verified extra copy out of the watched folders before retrying. If the correct association is uncertain, preserve both versions for manual recovery. A split with unreadable siblings and a rollback following edits to shared data are also blocked to protect the original.
