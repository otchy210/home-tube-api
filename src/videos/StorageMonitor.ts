import { realpathSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'path';
import { META_DIR } from '../const';
import { StorageStatus } from '../types';
import { readdir } from '../utils/fsPromises';
import logger from '../utils/logger';
import { isVideoId, readVideoInfoAsync } from './VideoIdentity';
import { locate, locations, rootAvailable, sourceStamp, VideoLocation } from './VideoLocation';

const MOVIE_EXTENSIONS = new Set(['webm', 'mkv', 'flv', 'avi', 'mov', 'wmv', 'rm', 'mp4', 'm4v', 'mpg', 'mpg2', 'mpeg', 'mpeg2', '3gp']);

export const getExtension = (name: string): string => name.substring(name.lastIndexOf('.') + 1).toLowerCase();

export const isVideoName = (name: string): boolean => !name.startsWith('.') && name.includes('.') && MOVIE_EXTENSIONS.has(getExtension(name));

export const readDir = async (path: string, set: Set<string>, folders?: Set<string>): Promise<boolean> => {
    const dirents = await readdir(path, { withFileTypes: true });
    for (const dirent of dirents) {
        const currentPath = join(path, dirent.name);
        if (dirent.name.toLowerCase() === META_DIR) {
            if (!dirent.isDirectory() || dirent.name !== META_DIR) throw new Error('Invalid metadata directory');
            if (folders)
                for (const file of await readdir(currentPath, { withFileTypes: true })) {
                    if (file.name === 'migration.json') throw new Error('Interrupted migration');
                    if (isVideoId(file.name.toLowerCase()) || /^[0-9a-f]{32}$/.test(file.name)) folders.add(join(currentPath, file.name));
                }
        } else if (dirent.isDirectory()) {
            await readDir(currentPath, set, folders);
        } else if (dirent.isFile() && isVideoName(dirent.name)) {
            set.add(currentPath);
        }
    }
    return true;
};

const contains = (root: string, path: string) => {
    const local = relative(root, path);
    return !isAbsolute(local) && local.split(sep)[0] !== '..';
};

export type ScanResult = { videos: VideoLocation[]; blocked: Set<string> };
const count = (counts: Map<string, number>, key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);

// A single scan spans every enabled root. Count IDs even when a matching
// metadata directory is absent, so an isolated copy cannot win a race.
export default class StorageMonitor {
    private timer?: NodeJS.Timeout;
    private generation = 0;
    private readonly reused = new Map<string, string>();
    private status: StorageStatus = {};
    public reading = false;
    private pending = 0;
    private inspecting = new Set<string>();
    public getScanStatus() {
        return { count: this.pending, current: this.inspecting.values().next().value ?? null };
    }
    constructor(
        private readonly roots: string[],
        private readonly ffmpeg: string | undefined,
        private readonly publish: (result: ScanResult) => void,
        private readonly interval = 600_000
    ) {}

    public getStatus(): StorageStatus {
        return this.status;
    }

    public stop(): void {
        this.generation++;
        clearTimeout(this.timer);
        this.reading = false;
        this.status = {};
    }

    public moved(from: string, to: string): void {
        this.status[from].size--;
        this.status[to].size++;
    }

    public async scan(force = true): Promise<void> {
        clearTimeout(this.timer);
        const generation = ++this.generation;
        const active = () => this.generation === generation;
        this.reading = true;
        this.pending = 0;
        this.inspecting.clear();
        const blocked = new Set<string>();
        const folders = new Map<string, Set<string>>();
        const uniqueFolder = new Map<string, string | null>();
        const inputs: { root: string; path: string }[] = [];
        const names = new Map<string, number>();
        const ids = new Map<string, number>();
        const candidates: VideoLocation[] = [];
        this.status = Object.fromEntries(this.roots.map((root) => [root, { size: 0, status: 'reading' }]));
        try {
            const resolved = new Map<string, string>();
            for (const root of this.roots) {
                try {
                    if (!rootAvailable(root)) throw new Error('Root unavailable or migration in progress');
                    const real = realpathSync(root);
                    if (real.split(sep).some((part) => part.toLowerCase() === META_DIR)) throw new Error('Cannot watch managed data');
                    for (const [other, dir] of resolved) {
                        if (contains(dir, real) || contains(real, dir)) {
                            blocked.add(root);
                            blocked.add(other);
                            logger.warn('Overlapping storage roots', other, root);
                        }
                    }
                    resolved.set(root, real);
                } catch (error) {
                    blocked.add(root);
                    logger.error('Storage unavailable', root, error);
                }
            }
            for (const root of resolved.keys()) {
                if (blocked.has(root)) continue;
                const files = new Set<string>();
                try {
                    const managed = new Set<string>();
                    await readDir(root, files, managed);
                    folders.set(root, managed);
                    for (const folder of managed)
                        if (isVideoId(basename(folder).toLowerCase())) {
                            // Count noncanonical spellings as conflicts even on a
                            // case-insensitive mount. They must never qualify alone.
                            const canonical = basename(folder).toLowerCase();
                            uniqueFolder.set(canonical, uniqueFolder.has(canonical) ? null : folder);
                        }
                } catch (error) {
                    blocked.add(root);
                    logger.error('Storage scan failed', root, error);
                    continue;
                }
                if (!active()) return;
                this.status[root].size = files.size;
                for (const path of files) {
                    count(names, path.normalize());
                    inputs.push({ root, path });
                }
            }
            this.pending = inputs.length;
            let cursor = 0;
            const inspect = async () => {
                while (active() && cursor < inputs.length) {
                    const { root, path } = inputs[cursor++];
                    this.pending--;
                    this.inspecting.add(path);
                    try {
                        const stamp = sourceStamp(path);
                        const cached = locations.get(path);
                        const { id, meta } = !force && cached?.stamp === stamp ? cached : await readVideoInfoAsync(path, this.ffmpeg);
                        if (!active()) return;
                        if (id) count(ids, id);
                        if (stamp !== sourceStamp(path)) throw new Error('Source changed during scan');
                        candidates.push(locate(root, path, stamp, id, meta));
                    } catch (error) {
                        blocked.add(root);
                        logger.warn('Video held for review', path, error);
                    } finally {
                        if (active()) this.inspecting.delete(path);
                    }
                }
            };
            await Promise.all(Array.from({ length: Math.min(inputs.length, 4) }, inspect));
            if (!active()) return;
            // An orphaned copy of a UUID folder is also an ambiguous assignment.
            for (const candidate of candidates) folders.get(candidate.root)?.delete(candidate.metaDir);
            for (const [root, managed] of folders) {
                if (managed.size) {
                    blocked.add(root);
                    for (const path of managed) logger.warn('Unpaired metadata folder. Check the original location before moving videos.', path);
                }
            }
            const orphanParents = new Set<string>();
            for (const managed of folders.values()) {
                for (const folder of managed) if (isVideoId(basename(folder).toLowerCase())) orphanParents.add(dirname(dirname(folder)));
            }
            // A renamed legacy file followed by another file at its former
            // path must not transfer ratings to that file. A same-name
            // optimization alone, however, is a supported legacy operation.
            const inode = (stamp: string) => stamp.split(':', 2).join(':');
            const pathsByInode = new Map(candidates.map((v) => [inode(v.stamp), v.path]));
            const videos = candidates.filter((video) => {
                const prior = locations.get(video.path);
                if (!video.id) {
                    const moved = prior && !prior.id && pathsByInode.get(inode(prior.stamp));
                    if (video.directoryId && moved && moved !== video.path) this.reused.set(video.path, video.directoryId);
                    if (
                        (video.directoryId && this.reused.get(video.path) === video.directoryId) ||
                        (!video.directoryId && orphanParents.has(dirname(video.path)))
                    ) {
                        blocked.add(video.root);
                        logger.warn('Unconfirmed video identity. Inspect the original and its metadata.', video.path);
                        return false;
                    }
                }
                if (names.get(video.path.normalize()) !== 1 || (video.id && (ids.get(video.id) !== 1 || uniqueFolder.get(video.id) !== video.metaDir))) {
                    blocked.add(video.root);
                    logger.warn('Ambiguous video, inspect all copies before registering', video.path, video.id);
                    return false;
                }
                if (video.readOnly) blocked.add(video.root);
                return true;
            });
            videos.sort((a, b) => a.path.localeCompare(b.path));
            this.publish({ videos, blocked });
        } finally {
            if (active()) {
                this.reading = false;
                for (const status of Object.values(this.status)) status.status = 'waiting';
                this.timer = setTimeout(() => void this.scan(false), this.interval);
            }
        }
    }
}
