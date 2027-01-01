import { randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parsePath } from '../utils/PathUtils';
import { isVideoName } from '../videos/StorageMonitor';
import { assertCanWriteVideoId, isVideoId, readVideoId, UnsupportedRemuxError } from '../videos/VideoIdentity';
import { Directory, FileState, ensure, exists, folderId, inside, metadataBytes, properties, readJson, regular, rootPath, snapshot } from './files';
import { previewTagging } from './verification';

export type Request = {
    root: string;
    backup?: string;
    config?: string;
    register?: string;
    split?: string;
    ffmpeg?: string;
    mode: 'check' | 'apply' | 'resume' | 'rollback' | 'check-rollback';
};

export type Entry = {
    path: string;
    id: string;
    previous?: string;
    action: 'migrate' | 'register' | 'rekey' | 'fork';
    otherOwners?: number;
    source: FileState;
    folder?: Directory;
};

type Report = { path: string; status: 'ready' | 'unchanged' | 'held'; reason?: string; action?: Entry['action']; warning?: string };
export const writable = (path: string) => {
    accessSync(path, constants.W_OK);
    ensure(lstatSync(path).mode & 0o222, 'Read-only: ' + path);
};

export const paths = (root: string, item: Entry) => {
    const path = join(root, item.path);
    ensure(relative(root, path) === item.path && !isAbsolute(item.path) && inside(root, path) && isVideoName(basename(path)), 'Invalid relative video path');
    ensure(
        !item.path.toLowerCase().split(sep).includes('.home-tube') && isVideoId(item.id) && (item.previous === undefined || isVideoId(item.previous)),
        'Invalid entry'
    );
    ensure(['migrate', 'register', 'rekey', 'fork'].includes(item.action), 'Invalid operation');
    ensure(item.action === 'register' || !!item.folder, 'Missing metadata state');
    ensure(item.action === 'migrate' || item.previous !== item.id, 'Invalid copy target');
    const home = join(dirname(path), '.home-tube');
    const old = item.action === 'migrate' ? parsePath(path).metaDir : join(home, item.previous ?? item.id);
    return { path, home, old, target: join(home, item.id) };
};

const visit = (
    root: string,
    visitVideo: (path: string) => void,
    issue: (path: string, reason: string) => void,
    managed: (path: string) => void,
    resuming: boolean
) => {
    const walk = (dir: string) => {
        for (const name of readdirSync(dir).sort()) {
            const path = join(dir, name);
            const st = lstatSync(path);
            if (name.toLowerCase() === '.home-tube') {
                ensure(st.isDirectory() && name === '.home-tube', 'Invalid managed directory: ' + path);
                ensure(
                    (resuming && dir === root) || !exists(join(path, 'migration.json')),
                    'Pending migration. Use --resume or --rollback on the original root.'
                );
                for (const key of readdirSync(path)) {
                    if (isVideoId(key.toLowerCase()) || /^[0-9a-f]{32}$/.test(key)) managed(join(path, key));
                }
            } else if (st.isSymbolicLink()) issue(path, 'Symbolic link');
            else if (st.isDirectory()) walk(path);
            else if (isVideoName(name)) {
                if (st.isFile()) visitVideo(path);
                else issue(path, 'Not a regular file');
            }
        }
    };
    walk(root);
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
export function configuredRoots(args: Request) {
    const roots = [args.root];
    if (args.config) {
        const config = readJson(args.config);
        ensure(Array.isArray(config.storages), 'Invalid config');
        let selected = 0;
        for (const storage of config.storages) {
            ensure(typeof storage?.path === 'string', 'Invalid storage path');
            const root = rootPath(storage.path);
            if (root === args.root) {
                selected++;
                continue;
            }
            roots.push(root);
        }
        ensure(selected === 1, 'Select exactly one configured root');
        if (!args.ffmpeg && typeof config.ffmpeg === 'string' && config.ffmpeg) args.ffmpeg = config.ffmpeg;
    }
    for (const [i, root] of roots.entries()) {
        for (const other of [...roots.slice(i + 1), ...(args.backup ? [args.backup] : [])]) {
            ensure(!inside(root, other) && !inside(other, root), 'Overlapping roots or backup');
        }
    }
    return roots;
}

function inventory(args: Request, roots: string[]) {
    const { root, ffmpeg } = args;
    const reports: Report[] = [];
    const uncertain = new Set<string>();
    const held = (file: string, reason: string) => {
        if (isVideoName(basename(file))) uncertain.add(dirname(file));
        reports.push({ path: relative(root, file), status: 'held', reason });
    };
    const count = new Map<string, number>();
    const add = (key: string) => count.set(key, (count.get(key) ?? 0) + 1);
    const candidates: { file: string; previous?: string; source: FileState }[] = [];
    const orphaned = new Set<string>();
    // A moved video can leave its UUID folder behind in a different parent.
    // Index those folders even where no video currently references them.
    const locations = new Map<string, Set<string>>();
    for (const storage of roots) {
        visit(
            storage,
            (file) => {
                const legacy = parsePath(file).metaDir;
                add(legacy);
                try {
                    const source = regular(file);
                    const previous = readVideoId(file, ffmpeg);
                    if (previous) {
                        const folder = join(dirname(legacy), previous);
                        add(previous);
                        add(folder);
                    }
                    if (storage === root) candidates.push({ file, previous, source });
                } catch (err) {
                    if (storage === root) held(file, message(err));
                    else throw err;
                }
            },
            held,
            (folder) => {
                if (storage === root) orphaned.add(folder);
                const key = basename(folder).toLowerCase();
                if (!isVideoId(key)) return;
                const paths = locations.get(key) ?? new Set<string>();
                paths.add(folder);
                locations.set(key, paths);
            },
            args.mode === 'resume' && storage === root
        );
    }
    for (const file of orphaned) if (!count.has(file)) held(file, 'Orphaned managed folder');
    return { candidates, reports, count, locations, uncertain, held };
}

const checkLocation = (locations: Map<string, Set<string>>, id: string, expected: string) => {
    const folders = locations.get(id);
    if (folders && (folders.size !== 1 || !folders.has(expected))) {
        throw new Error('UUID folder exists in a different location. Inspect ' + id + ' at ' + [...folders].join(', '));
    }
};

// A pause gives external tools time to create new copies or name collisions.
// Recheck the entire selected inventory before replaying any saved action.
export function checkResume(args: Request, roots: string[], entries: Entry[]) {
    const { candidates, count, locations, uncertain } = inventory(args, roots);
    const videos = new Map(candidates.map((video) => [video.file, video.previous]));
    for (const item of entries) {
        const { path, target, old } = paths(args.root, item);
        const id = videos.get(path);
        ensure(videos.has(path) && (id === item.id || id === item.previous), 'Video changed during interruption: ' + item.path);
        ensure(count.get(parsePath(path).metaDir) === 1, 'Ambiguous normalized name: ' + item.path);
        ensure((count.get(item.id) ?? 0) === (id === item.id ? 1 : 0), 'Duplicate UUID: ' + item.path);
        checkLocation(locations, item.id, target);
        if (item.otherOwners !== undefined) {
            ensure(
                !uncertain.has(dirname(path)) && (count.get(old) ?? 0) === item.otherOwners + (id === item.previous ? 1 : 0),
                'Changed UUID ownership: ' + item.path
            );
        }
    }
}

const checkSource = (file: string, source: FileState) => {
    const current = regular(file);
    ensure(current.token === source.token && current.bytes === source.bytes, 'Video changed during inspection');
    ensure(current.changed === source.changed, 'Video ctime changed during inspection. Pause other writers and preview again.');
};

function preview(args: Request, roots: string[], entries: Entry[], reports: Report[]) {
    const excluded = args.backup ? [...roots, args.backup] : roots;
    const planned = new Map(reports.filter((r) => r.status === 'ready').map((r) => [r.path, r]));
    for (const item of entries) {
        if (item.previous === item.id) continue;
        const report = planned.get(item.path)!;
        try {
            const warning = previewTagging(join(args.root, item.path), item.id, args.ffmpeg, excluded);
            if (warning) report.warning = warning;
        } catch (error) {
            report.status = 'held';
            report.reason = error instanceof UnsupportedRemuxError ? message(error) : 'Preview failed. Resolve before applying: ' + message(error);
        }
    }
    // A long preview may outlive changes to one of the earlier entries.
    return entries.filter((item) => {
        const report = planned.get(item.path)!;
        const { path, old, target } = paths(args.root, item);
        try {
            checkSource(path, item.source);
            ensure(!exists(target) && (item.folder ? isDeepStrictEqual(snapshot(old), item.folder) : !exists(old)), 'Managed files changed during inspection');
        } catch (error) {
            report.status = 'held';
            report.reason = message(error);
        }
        return report.status === 'ready';
    });
}

export function plan(args: Request, roots: string[]) {
    const { root, ffmpeg } = args;
    const focus = args.register ?? args.split;
    const { reports, count, locations, candidates, uncertain, held } = inventory(args, roots);
    const reserved = new Set<string>();
    const entries: Entry[] = [];
    for (const { file, previous, source } of candidates) {
        const path = relative(root, file);
        const legacy = parsePath(file).metaDir;
        const home = dirname(legacy);
        const tagged = previous && join(home, previous);
        if (focus && path !== focus) continue;
        try {
            checkSource(file, source);
            ensure(count.get(legacy) === 1, 'Ambiguous normalized name');
            const hasLegacy = exists(legacy);
            let folder: Directory | undefined;
            let action: Entry['action'];
            if (args.split) {
                ensure(previous && tagged && !hasLegacy, 'Select a tagged copy without competing legacy data');
                ensure(!uncertain.has(dirname(file)), 'Cannot determine UUID ownership while a sibling is unreadable');
                if (exists(tagged)) {
                    folder = snapshot(tagged);
                    ensure(!folder.files['converted.mp4'], 'Unexpected converted video in UUID folder');
                    action = count.get(tagged) === 1 ? 'rekey' : 'fork';
                } else action = 'register';
            } else if (args.register) {
                ensure(!previous && !hasLegacy, 'Select a new untagged file without legacy data');
                action = 'register';
            } else {
                if (previous) {
                    ensure(count.get(previous) === 1, 'Duplicate UUID');
                    checkLocation(locations, previous, join(home, previous));
                    if (tagged && exists(tagged)) {
                        ensure(!hasLegacy, 'Competing legacy and UUID folders');
                        folderId(tagged);
                        reports.push({ path, status: 'unchanged' });
                        continue;
                    }
                }
                ensure(hasLegacy, previous ? 'Missing matching folder' : 'No legacy folder. Use --register for a new video');
                folder = snapshot(legacy);
                action = 'migrate';
                const meta = join(legacy, 'meta.json');
                if (exists(meta)) {
                    let oldName;
                    try {
                        oldName = readJson(meta).name;
                    } catch {
                        /* Regenerate invalid technical metadata. */
                    }
                    ensure(typeof oldName !== 'string' || oldName.normalize() === basename(file).normalize(), 'Legacy filename mismatch');
                }
            }
            if (folder) {
                const from = action === 'migrate' ? legacy : tagged!;
                if (folder.files['properties.json']) properties(join(from, 'properties.json'));
                writable(from);
                for (const name of ['properties.json', 'meta.json', 'converted.mp4']) if (folder.files[name]) writable(join(from, name));
            }
            writable(root);
            const top = join(root, '.home-tube');
            if (exists(top)) writable(top);
            writable(file);
            writable(dirname(file));
            if (exists(home)) writable(home);
            assertCanWriteVideoId(file, ffmpeg);
            const id = previous && !args.split ? previous : randomUUID();
            ensure(!reserved.has(id) && !locations.has(id) && !exists(join(home, id)) && (id === previous || !count.has(id)), 'UUID already in use');
            reserved.add(id);
            entries.push({ path, id, previous, action, source, folder, ...(args.split && tagged && { otherOwners: (count.get(tagged) ?? 1) - 1 }) });
            reports.push({ path, status: 'ready', action });
        } catch (err) {
            held(file, message(err));
        }
    }
    if (focus)
        ensure(
            reports.some((report) => report.path === focus),
            'Select a video by its exact relative path'
        );
    // Apply backs up every candidate before attempting its real remux.
    // Reserve that space even for a video the trial remux could not preserve.
    const ready = args.mode === 'check' ? preview(args, roots, entries, reports) : entries;
    const deletions = ready.flatMap((entry) =>
        entry.action === 'migrate' && entry.folder?.files['converted.mp4'] ? [entry.folder.files['converted.mp4']] : []
    );
    const backupBytes = entries.reduce((bytes, e) => bytes + e.source.bytes + metadataBytes(e.folder), 0);
    const stagingBytes = entries.reduce((bytes, e) => Math.max(bytes, e.source.bytes + metadataBytes(e.folder)), 0);
    return {
        entries: ready,
        summary: {
            root,
            ready: ready.length,
            unchanged: reports.filter((r) => r.status === 'unchanged').length,
            held: reports.filter((r) => r.status === 'held').length,
            conversions: deletions.length,
            reclaimBytes: deletions.reduce((n, f) => n + f.bytes, 0),
            backupBytes,
            stagingBytes,
            reports,
        },
    };
}
