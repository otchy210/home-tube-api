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
import { Directory, FileState, backupFile, compare, directory, ensure, exists, folderId, properties, readJson, regular, snapshot, syncFile } from './files';
import { Entry, paths } from './plan';

type State = { step: number; source: FileState; folder?: Directory };
type Journal = {
    held?: string;
    stage?: { name: string; id: string };
    backup: { source: FileState; folder?: Directory };
    state: State;
    next?: State;
};
export type Run = { root: string; backup: string; ffmpeg?: string; undo: boolean; verifyOnly?: boolean; checkpoint?: (step: number) => void };
const PROPERTIES = 'properties.json';
const META = 'meta.json';
const CONVERTED = 'converted.mp4';

export function processEntry(run: Run, item: Entry) {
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
    const matches = (state: State, published = false) => {
        assertParents();
        const current = regular(path);
        if (published) state.source.changed ??= current.changed;
        if (!isDeepStrictEqual(current, state.source)) return false;
        const before = state.step < 2;
        if (before && exists(target)) return false;
        if (!before && moved && exists(old)) return false;
        // Undo rejoins the originally shared UUID. Check its ownership *before*
        // touching the copy, including preflight and each reverse transition.
        if (!before && item.action === 'fork' && (!exists(old) || !isDeepStrictEqual(snapshot(old), item.folder))) return false;
        if (!before && item.action === 'register' && item.previous && exists(old)) return false;
        const dir = before ? old : target;
        if (!state.folder) return !exists(dir);
        if (!exists(dir)) return false;
        const actual = snapshot(dir);
        if (published) for (const [name, file] of Object.entries(state.folder.files)) file.changed ??= actual.files[name]?.changed;
        return isDeepStrictEqual(actual, state.folder);
    };
    const verify = (record: Journal, published = false) => {
        ensure(matches(record.state, published), 'Video or managed files changed: ' + item.path);
        ensure(isDeepStrictEqual(backupState(), record.backup), 'Backup changed: ' + item.path);
    };

    // Nothing in the library is modified before the per-video backup is complete.
    ensure(realpathSync(parent) === parent, 'Changed video parent');
    if (run.undo && !exists(log)) {
        ensure(!run.verifyOnly && !exists(target) && isDeepStrictEqual(regular(path), item.source), 'Missing migration progress: ' + item.path);
        return;
    }
    if (!run.verifyOnly) {
        directory(home);
        directory(saved);
    }
    let journal: Journal;
    if (!exists(log)) {
        const state: State = { step: 0, source: item.source, folder: item.folder };
        ensure(matches(state), 'Changed since planning: ' + item.path);
        backupFile(path, savedVideo);
        if (item.folder) {
            directory(savedData);
            for (const name of Object.keys(item.folder.files)) backupFile(join(old, name), join(savedData, name));
            ensure(isDeepStrictEqual(Object.keys(snapshot(savedData).files), Object.keys(item.folder.files)), 'Unexpected backup contents');
        }
        journal = { state, backup: backupState() };
        verify(journal);
        writeJson(log, journal);
    } else {
        journal = readJson(log) as unknown as Journal;
        if (journal.held && journal.state.step === 0) return journal.held;
        if (journal.next) {
            // The previous process may have stopped on either side of the rename/unlink.
            if (matches(journal.next, true)) journal.state = journal.next;
            delete journal.next;
        }
        ensure(Number.isInteger(journal.state.step) && journal.state.step >= 0 && journal.state.step <= 5, 'Invalid migration step');
        verify(journal);
        if (run.verifyOnly) {
            ensure(journal.state.step === 5, 'Incomplete migration');
            return;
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
                    } catch (error) {
                        if (!(error instanceof UnsupportedRemuxError)) throw error;
                        // The original is untouched. One unsafe remux must not stall the whole library.
                        verify(journal);
                        journal.held = error.message;
                        writeJson(log, journal);
                        return error.message;
                    }
                }
                ensure(readVideoId(ready, run.ffmpeg) === (run.undo ? item.previous : item.id), 'Unexpected video UUID');
                // A tag-only remux must not make all existing previews look stale.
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
                    next.folder = item.folder;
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
                        const props = properties(copy);
                        skip = !Object.hasOwn(props, 'mp4');
                        delete props.mp4;
                        value = props;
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
                    next.folder.files[name] = regular(ready, true);
                    advance(next, () => renameSync(ready, file));
                }
            }
        }
        verify(journal);
        ensure(readVideoId(path, run.ffmpeg) === (run.undo ? item.previous : item.id), 'Final video UUID differs');
        if (run.undo) {
            compare(path, savedVideo);
            if (item.folder) for (const name of Object.keys(item.folder.files)) compare(join(old, name), join(savedData, name));
        }
    } finally {
        if (exists(work) && folderId(work) === stageId) rmSync(work, { recursive: true, force: true });
    }
}
