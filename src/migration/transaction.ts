import {
    chmodSync,
    constants,
    copyFileSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    realpathSync,
    rmdirSync,
    renameSync,
    rmSync,
    unlinkSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeJson } from '../utils/atomicWrite';
import { probeVideoMeta, readVideoId, UnsupportedRemuxError, writeVideoId } from '../videos/VideoIdentity';
import { Directory, FileState, backupFile, compare, directory, ensure, exists, folderId, readJson, regular, snapshot, syncFile } from './files';
import { Entry, paths } from './plan';
import { ManagedCheck, compareManaged, fileChange, managedConflict, migratedProperties, withTaggedCopy } from './verification';

export type State = { step: number; source: FileState; folder?: Directory };
type Journal = {
    editor?: 'native-v1';
    held?: string;
    stage?: { name: string; id: string };
    backup: { source: FileState; folder?: Directory };
    state: State;
    next?: State;
};
export type Run = {
    root: string;
    roots: string[];
    backup: string;
    ffmpeg?: string;
    undo: boolean;
    verifyOnly?: 'complete' | 'partial';
    checkpoint?: (step: number) => void;
};
const PROPERTIES = 'properties.json';
const META = 'meta.json';
const CONVERTED = 'converted.mp4';

export function processEntry(run: Run, item: Entry): { verified?: State; held?: string } {
    const { path, home, target, old } = paths(run.root, item);
    const parent = dirname(path);
    const saved = join(run.backup, item.id);
    const savedVideo = join(saved, 'original' + extname(path));
    const savedData = join(saved, 'metadata');
    const log = join(saved, 'progress.json');
    const moved = item.action === 'migrate' || item.action === 'rekey';
    const backupState = () => ({ source: regular(savedVideo), ...(item.folder && { folder: snapshot(savedData) }) });
    const assertParents = () => {
        ensure(realpathSync(parent) === parent, 'Changed video parent');
        folderId(home);
        folderId(run.backup);
        folderId(saved);
    };
    // A fork keeps the shared folder in place. Never update the saved plan
    // when accepting a verified ctime for that separate, original directory.
    const shared = item.action === 'fork' ? structuredClone(item.folder) : undefined;
    const verifyBackup = (backup: Journal['backup']) => {
        const actual = backupState();
        if (isDeepStrictEqual(actual, backup)) return;
        const name = Object.keys({ ...backup.folder?.files, ...actual.folder?.files }).find(
            (key) => !isDeepStrictEqual(actual.folder?.files[key], backup.folder?.files[key])
        );
        const conflict = isDeepStrictEqual(actual.source, backup.source) ? join(savedData, name ?? '') : savedVideo;
        throw new Error('Backup changed: ' + conflict);
    };
    let journal: Journal;
    const matches = (state: State, backup?: Journal['backup'], phase: 'current' | 'published' | 'pending' = 'current') => {
        const beforeMove = state.step < 2;
        // A crash between a rename and its journal update leaves the staged
        // file without a ctime. Only that transition may lack a recorded time.
        const transition = phase === 'pending' ? Math.max(journal.state.step, state.step) : undefined;
        const pending = transition === 3 ? PROPERTIES : transition === 4 ? META : transition === 5 ? CONVERTED : undefined;
        // A pending operation can legitimately match its earlier location.
        // Only report a final conflict after checking the recorded state.
        const mismatch = (reason: string) => {
            if (phase === 'current' && backup) throw new Error('Video or managed files changed: ' + reason);
            return undefined;
        };
        const observe = () => {
            assertParents();
            const source = regular(path);
            if (phase === 'published') state.source.changed ??= source.changed;
            if (!isDeepStrictEqual(source, { ...state.source, changed: source.changed })) return mismatch(path + ': ' + fileChange(source, state.source));
            if (source.changed !== state.source.changed) {
                const pendingRename = transition === 1 && state.source.changed === undefined;
                if (!backup || (!pendingRename && typeof state.source.changed !== 'string')) return mismatch('Missing recorded ctime: ' + path);
            }
            if (beforeMove && exists(target)) return mismatch('Unexpected UUID directory: ' + target);
            if (!beforeMove && (moved || (item.action === 'register' && item.previous)) && exists(old)) return mismatch('Original directory occupied: ' + old);
            const files: ManagedCheck[] = [];
            const sharedConflict = !beforeMove && shared && managedConflict(old, shared, 0, files, run.undo);
            if (sharedConflict) return mismatch(sharedConflict);
            const dir = beforeMove ? old : target;
            const conflict = managedConflict(dir, state.folder, state.step, files, run.undo, pending);
            if (conflict) return mismatch(conflict);
            return { source, files };
        };
        const current = observe();
        if (!current) return false;
        if (!current.files.length && current.source.changed === state.source.changed) return true;
        if (!backup) return false;
        const changed = 'Video or managed files changed during verification: ' + item.path;
        const recheck = () => {
            const observed = observe();
            ensure(observed, changed);
            verifyBackup(backup);
            return observed;
        };
        // Compare the video first, since regenerated meta.json describes it.
        // A change to ANY file invalidates the entire pass, even if we already
        // read that file. Reuse a private tagged copy across attempts.
        let attempts = 0;
        const compareStable = (expected?: string): typeof current => {
            let before = recheck();
            while (attempts < 3) {
                if (before.source.changed !== state.source.changed) {
                    if (!expected) {
                        return withTaggedCopy(savedVideo, item.id, run.ffmpeg, [...run.roots, run.backup], compareStable, journal.editor === undefined);
                    }
                    compare(path, expected);
                }
                for (const file of before.files) compareManaged(file, savedData, path, run.ffmpeg);
                const after = recheck();
                if (isDeepStrictEqual(before, after)) return after;
                before = after;
                attempts++;
            }
            throw new Error('File ctime kept changing during comparison. Pause other writers and retry: ' + item.path);
        };
        const verified = compareStable(state.step === 0 || item.previous === item.id ? savedVideo : undefined);
        ensure(isDeepStrictEqual(verified, recheck()), changed);
        state.source.changed = verified.source.changed;
        for (const file of verified.files) file.recorded.changed = file.changed;
        return true;
    };
    const verify = (record: Journal, published = false) => {
        ensure(matches(record.state, record.backup, published ? 'published' : 'current'), 'Video or managed files changed: ' + item.path);
        verifyBackup(record.backup);
    };

    // Nothing in the library is modified before the per-video backup is complete.
    ensure(realpathSync(parent) === parent, 'Changed video parent');
    const hasLog = exists(log);
    if (run.undo && !hasLog) {
        ensure(run.verifyOnly !== 'complete' && !exists(target) && isDeepStrictEqual(regular(path), item.source), 'Missing migration progress: ' + item.path);
        return {};
    }
    if (!run.verifyOnly) {
        directory(home);
        directory(saved);
    }
    if (!hasLog) {
        ensure(!run.verifyOnly, 'Missing migration progress: ' + item.path);
        const state: State = { step: 0, source: { ...item.source }, folder: item.folder };
        ensure(matches(state), 'Changed since planning: ' + item.path);
        backupFile(path, savedVideo);
        if (item.folder) {
            directory(savedData);
            for (const name of Object.keys(item.folder.files)) backupFile(join(old, name), join(savedData, name));
            ensure(isDeepStrictEqual(Object.keys(snapshot(savedData).files), Object.keys(item.folder.files)), 'Unexpected backup contents');
        }
        journal = { state, backup: backupState() };
        // An edit during the initial copy could affect both sides. The backup
        // only becomes a reference after the planned state still matches.
        ensure(matches(state), 'Video or managed files changed while backing up: ' + item.path);
        verifyBackup(journal.backup);
        writeJson(log, journal);
    } else {
        journal = readJson(log) as unknown as Journal;
        ensure(journal.editor === undefined || journal.editor === 'native-v1', 'Unknown migration editor');
        if (journal.held && journal.state.step === 0) return { held: journal.held };
        if (journal.next) {
            // The previous process may have stopped on either side of the rename/unlink.
            if (matches(journal.next, journal.backup, 'pending')) journal.state = journal.next;
            delete journal.next;
        }
        ensure(Number.isInteger(journal.state.step) && journal.state.step >= 0 && journal.state.step <= 5, 'Invalid migration step');
        verify(journal);
        if (run.verifyOnly) {
            ensure(run.verifyOnly !== 'complete' || journal.state.step === 5, 'Incomplete migration');
            ensure(readVideoId(savedVideo, run.ffmpeg) === item.previous, 'Unexpected original UUID: ' + savedVideo);
            return { verified: journal.state };
        }
        writeJson(log, journal);
    }

    const advance = (state: State, change: () => void) => {
        journal.next = state;
        writeJson(log, journal);
        verify(journal);
        change();
        run.checkpoint?.(state.step);
        journal.state = state;
        delete journal.next;
        verify(journal, true);
        writeJson(log, journal);
    };

    // Endpoints (0 and 5) represent a complete legacy/new record. Each
    // intervening checkpoint describes the last published file or directory.
    // A process may have exited between publishing a file and cleaning
    // up. Only reclaim a verified, empty directory from this item's journal.
    if (journal.stage && /^\.migrate-[A-Za-z0-9]{6}$/.test(journal.stage.name)) {
        const previous = join(home, journal.stage.name);
        if (exists(previous) && folderId(previous) === journal.stage.id && !readdirSync(previous).length) rmdirSync(previous);
    }
    const work = mkdtempSync(join(home, '.migrate-'));
    const stageId = folderId(work);
    try {
        journal.stage = { name: basename(work), id: stageId };
        writeJson(log, journal);
        // Forward and reverse transitions both use the same write-ahead check.
        while (journal.state.step !== (run.undo ? 0 : 5)) {
            const current = journal.state;
            const next = { ...current, step: current.step + (run.undo ? -1 : 1) };
            const step = Math.max(current.step, next.step);
            if (step === 1) {
                if (!run.undo) ensure(readVideoId(path, run.ffmpeg) === item.previous, 'Video UUID changed after inspection');
                if (item.previous === item.id) {
                    ensure(readVideoId(path, run.ffmpeg) === item.id, 'Existing UUID changed');
                    advance(next, () => {});
                    continue;
                }
                const ready = join(work, 'source' + extname(path));
                if (run.undo) {
                    copyFileSync(savedVideo, ready, constants.COPYFILE_EXCL);
                    compare(ready, savedVideo);
                } else {
                    try {
                        writeVideoId(path, ready, item.id, run.ffmpeg);
                        // Persist the editor with the pending rename. Older journals
                        // without this field used FFmpeg for every file format.
                        journal.editor = 'native-v1';
                    } catch (error) {
                        if (!(error instanceof UnsupportedRemuxError)) throw error;
                        // The original is untouched. Hold just this video.
                        verify(journal);
                        journal.held = error.message;
                        writeJson(log, journal);
                        return { held: error.message };
                    }
                }
                ensure(readVideoId(ready, run.ffmpeg) === (run.undo ? item.previous : item.id), 'Unexpected video UUID');
                // Tagging must not make all existing previews look stale.
                const input = lstatSync(path);
                chmodSync(ready, input.mode & 0o777);
                utimesSync(ready, input.atime, input.mtime);
                syncFile(ready);
                next.source = regular(ready, true);
                advance(next, () => renameSync(ready, path));
            } else if (step === 2) {
                if (moved) {
                    const from = run.undo ? target : old;
                    const to = run.undo ? old : target;
                    advance(next, () => {
                        ensure(!exists(to), 'Metadata destination exists');
                        renameSync(from, to);
                    });
                } else if (run.undo) {
                    next.folder = shared;
                    advance(next, () => renameSync(target, join(work, 'released')));
                } else {
                    const ready = join(work, 'metadata');
                    mkdirSync(ready);
                    if (item.action === 'fork' && item.folder) {
                        for (const name of Object.keys(item.folder.files)) backupFile(join(savedData, name), join(ready, name));
                    }
                    next.folder = snapshot(ready);
                    advance(next, () => renameSync(ready, target));
                }
            } else {
                const folder = current.folder!;
                const name = step === 3 ? PROPERTIES : step === 4 ? META : CONVERTED;
                const file = join(target, name);
                const copy = join(savedData, name);
                const ready = join(work, name);
                let value: unknown;
                let skip = false;
                if (name === PROPERTIES) {
                    if (folder.files[name]) {
                        value = migratedProperties(copy);
                        skip = value === undefined;
                    } else skip = true;
                } else if (name === META) {
                    if (!run.undo) {
                        const meta = probeVideoMeta(path, run.ffmpeg);
                        ensure(
                            meta.fileSize === current.source.bytes && meta.width && meta.height && meta.vcodec && meta.length && meta.length > 0,
                            'Invalid regenerated metadata'
                        );
                        value = meta;
                    }
                } else {
                    skip = item.action !== 'migrate' || !item.folder?.files[name];
                    if (!run.undo) {
                        ensure(readVideoId(path, run.ffmpeg) === item.id, 'Tagged video changed');
                        if (item.folder) {
                            for (const name of Object.keys(item.folder.files)) {
                                if (name !== META && name !== PROPERTIES) compare(join(target, name), join(savedData, name));
                            }
                        }
                    }
                }
                if (skip) {
                    advance(next, () => {});
                    continue;
                }
                next.folder = { ...folder, files: { ...folder.files } };
                const remove = run.undo ? !item.folder?.files[name] : name === CONVERTED;
                if (remove) {
                    delete next.folder.files[name];
                    advance(next, () => unlinkSync(file));
                } else {
                    if (run.undo) {
                        copyFileSync(copy, ready, constants.COPYFILE_EXCL);
                        compare(copy, ready);
                        syncFile(ready);
                    } else {
                        writeFileSync(ready, JSON.stringify(value), { flag: 'wx', flush: true, mode: folder.files[name] ? lstatSync(file).mode : 0o600 });
                        ensure(isDeepStrictEqual(readJson(ready), JSON.parse(JSON.stringify(value))), 'Cannot verify new metadata');
                    }
                    const staged = regular(ready, true);
                    next.folder.files[name] = staged;
                    advance(next, () => {
                        renameSync(ready, file);
                        staged.changed = regular(file).changed;
                    });
                }
            }
        }
        const recorded = journal.state.source.changed;
        ensure(readVideoId(path, run.ffmpeg) === (run.undo ? item.previous : item.id), 'Final video UUID differs');
        verify(journal);
        if (run.undo || journal.state.source.changed !== recorded) writeJson(log, journal);
        if (run.undo) {
            compare(path, savedVideo);
            if (item.folder) for (const name of Object.keys(item.folder.files)) compare(join(old, name), join(savedData, name));
        }
        return {};
    } finally {
        if (exists(work) && folderId(work) === stageId) rmSync(work, { recursive: true, force: true });
    }
}
