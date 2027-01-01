import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { writeJson } from '../utils/atomicWrite';
import { isVideoId } from '../videos/VideoIdentity';
import { directory, ensure, exists, folderId, readJson, requireSpace, rootPath } from './files';
import { Entry, Request, checkResume, configuredRoots, plan } from './plan';
import { processEntry, Run } from './transaction';

type Manifest = {
    version: 1;
    id: string;
    root: string;
    rootId: string;
    roots: string[];
    backup: string;
    entries: Entry[];
    status: 'prepared' | 'running' | 'complete' | 'restoring' | 'restored';
};

const manifestAt = (root: string, backup: string): Manifest => {
    const record = readJson(join(backup, 'plan.json')) as unknown as Manifest;
    ensure(
        record.version === 1 && record.root === root && record.rootId === folderId(root) && record.backup === backup && isVideoId(record.id),
        'Backup does not belong to this root'
    );
    ensure(
        Array.isArray(record.entries) && Array.isArray(record.roots) && ['prepared', 'running', 'complete', 'restoring', 'restored'].includes(record.status),
        'Invalid migration plan'
    );
    return record;
};

// Use a separate file per invocation so two concurrent resumes cannot both
// acquire a previously interrupted transaction's lock.
const lock = (folder: string) => {
    const prefix = '.running-';
    const host = hostname();
    const file = join(folder, prefix + randomUUID());
    writeJson(file, { host, pid: process.pid });
    const release = () => unlinkSync(file);
    try {
        for (const name of readdirSync(folder)) {
            if (!name.startsWith(prefix) || name === basename(file)) continue;
            const data = readJson(join(folder, name));
            ensure(data.host === host && typeof data.pid === 'number' && data.pid > 0, 'Verify migration owner on the original host');
            try {
                process.kill(data.pid, 0);
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code === 'ESRCH') continue;
                throw err;
            }
            throw new Error('Another migration is running');
        }
        return release;
    } catch (err) {
        release();
        throw err;
    }
};

// Resolve aliases such as /tmp before checking watched roots. Do not create
// anything until the plan and the free space on the target volume are known.
const backupLocation = (input: string) => {
    const target = resolve(input);
    const names = [basename(target)];
    let parent = dirname(target);
    while (!exists(parent)) {
        ensure(parent !== dirname(parent), 'Backup volume is unavailable');
        names.unshift(basename(parent));
        parent = dirname(parent);
    }
    const storage = realpathSync.native(parent);
    folderId(storage);
    const path = join(storage, ...names);
    if (exists(path)) {
        folderId(path);
        ensure(realpathSync(path) === path, 'Use the canonical backup directory');
        return { path, storage: path, missing: [] };
    }
    return { path, storage, missing: names };
};

export function runMigration(request: Request, checkpoint?: Run['checkpoint']) {
    const root = rootPath(request.root);
    ensure(root !== dirname(root), 'Choose a library folder');
    const args = { ...request, root };
    const mode = args.mode;
    const location = args.backup ? backupLocation(args.backup) : undefined;
    const backup = location?.path;
    args.backup = backup;
    const roots = configuredRoots(args);
    const home = join(root, '.home-tube');
    const marker = join(home, 'migration.json');
    if (exists(home)) folderId(home);
    for (let parent = dirname(root); parent !== dirname(parent); parent = dirname(parent)) {
        ensure(!exists(join(parent, '.home-tube', 'migration.json')), 'An ancestor has an unfinished migration');
    }
    const fresh = mode === 'check' || mode === 'apply';
    ensure(!(args.register && args.split) && (fresh || (!args.register && !args.split)), 'Select one operation');
    let manifest: Manifest;
    let summary;
    if (fresh) {
        const result = plan(args, roots);
        summary = result.summary;
        if (mode === 'check' || !result.entries.length) return summary;
        ensure(location && backup, 'Supply --backup outside all watched folders');
        const { storage, missing } = location;
        requireSpace(root, summary.stagingBytes + (lstatSync(storage).dev === lstatSync(root).dev ? summary.backupBytes : 0));
        requireSpace(storage, summary.backupBytes);
        let parent = storage;
        for (const name of missing) {
            parent = join(parent, name);
            directory(parent);
        }
        folderId(backup);
        ensure(realpathSync(backup) === backup, 'Use the canonical backup directory');
        ensure(readdirSync(backup).length === 0, 'Use an empty backup directory');
        manifest = { version: 1, id: randomUUID(), root, roots, rootId: folderId(root), backup, entries: result.entries, status: 'prepared' };
    } else {
        ensure(backup, 'Use the same --backup as --apply');
        manifest = manifestAt(root, backup);
    }
    const release = lock(backup);
    try {
        const file = join(backup, 'plan.json');
        if (fresh) {
            ensure(!exists(file), 'Backup already in use');
            writeJson(file, manifest);
        }
        manifest = manifestAt(root, backup);
        if (mode === 'resume')
            ensure(
                roots.length === manifest.roots.length && roots.every((path) => manifest.roots.includes(path)),
                'Re-use the original --config to verify all roots'
            );
        const undo = mode === 'rollback';
        if (!undo) ensure(manifest.status !== 'restoring' && manifest.status !== 'restored', 'Use --rollback for a restore in progress');

        if (!exists(marker)) {
            if (manifest.status === 'restored' || (!undo && manifest.status === 'complete')) return { root, status: manifest.status };
            ensure(manifest.status === 'prepared' || (undo && manifest.status === 'complete'), 'Missing migration marker');
            // Refuse a stale rollback before changing visibility or any migrated item.
            if (undo && manifest.status === 'complete') for (const item of manifest.entries) processEntry({ root, backup, undo, verifyOnly: true }, item);
            directory(home);
            // Serialize publishers using different backup directories. Never expose
            // an empty or half-written marker to the server or a recovery command.
            const releaseHome = lock(home);
            try {
                ensure(!exists(marker), 'Another migration owns this root');
                writeJson(marker, { id: manifest.id, backup });
            } finally {
                releaseHome();
            }
        }
        const ownsMarker = () => {
            folderId(home);
            const data = readJson(marker);
            ensure(data.id === manifest.id && data.backup === backup, 'A different migration owns this root');
        };
        ownsMarker();
        if (mode === 'resume') checkResume(args, roots, manifest.entries);
        if (!undo && manifest.status === 'prepared') {
            manifest.status = 'running';
            writeJson(file, manifest);
        }
        if (undo) {
            manifest.status = 'restoring';
            writeJson(file, manifest);
        }
        const entries = undo ? manifest.entries.slice().reverse() : manifest.entries;
        let completed = 0;
        const outcomes = new Map<string, string>();
        for (const item of entries) {
            ownsMarker();
            try {
                const held = processEntry({ root, backup, ffmpeg: args.ffmpeg, undo, checkpoint }, item);
                if (held) outcomes.set(item.path, held);
                else completed++;
            } catch (err) {
                throw new Error(
                    [
                        item.path,
                        err instanceof Error ? err.message : String(err),
                        completed + ' completed, 1 failed. Keep the backup. Use ' + (undo ? '--rollback' : '--resume or --rollback'),
                    ].join(': '),
                    { cause: err }
                );
            }
        }
        manifest.status = undo ? 'restored' : 'complete';
        writeJson(file, manifest);
        ownsMarker();
        unlinkSync(marker);
        const reports = summary?.reports.filter((r) => r.status !== 'ready') ?? [];
        const results = entries.map(({ path, id }) =>
            outcomes.has(path) ? { path, status: 'held', reason: outcomes.get(path) } : { path, id, status: undo ? 'restored' : 'migrated' }
        );
        return { ...summary, root, backup, status: manifest.status, completed, held: (summary?.held ?? 0) + outcomes.size, reports: [...reports, ...results] };
    } finally {
        release();
    }
}
