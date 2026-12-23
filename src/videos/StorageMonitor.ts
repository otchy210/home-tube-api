import { join } from 'path';
import { META_DIR } from '../const';
import { StorageMonitorStatus } from '../types';
import { readdir } from '../utils/fsPromises';
import logger from '../utils/logger';

// https://en.wikipedia.org/wiki/Video_file_format
const MOVIE_EXTENSIONS = new Set(['webm', 'mkv', 'flv', 'avi', 'mov', 'wmv', 'rm', 'mp4', 'm4v', 'mpg', 'mpg2', 'mpeg', 'mpeg2', '3gp']);

export const getExtension = (name: string): string => {
    const dotIndex = name.lastIndexOf('.');
    return name.substring(dotIndex + 1).toLowerCase();
};

export const isVideoName = (name: string): boolean => {
    return !name.startsWith('.') && name.includes('.') && MOVIE_EXTENSIONS.has(getExtension(name));
};

export const readDir = async (path: string, set: Set<string>): Promise<boolean> => {
    const dirents = await readdir(path, { withFileTypes: true });
    const promises: Promise<boolean>[] = [];
    for (const dirent of dirents) {
        const currentPath = join(path, dirent.name);
        if (dirent.isDirectory() && dirent.name !== META_DIR) {
            promises.push(readDir(currentPath, set));
        } else if (dirent.isFile() && isVideoName(dirent.name)) {
            set.add(currentPath);
        }
    }
    await Promise.all(promises);
    return true;
};

export type StorageListener = (added: Set<string>, removed: Set<string>) => Promise<void>;

export default class StorageMonitor {
    private path: string;
    private intervalInSecond: number;
    private current = new Set<string>();
    private changedDuringScan = new Set<string>();
    private listener: StorageListener;
    private tid: NodeJS.Timeout | undefined;
    private status: StorageMonitorStatus = 'initialized';

    public constructor(path: string, intervalInSecond: number, listener: StorageListener) {
        this.path = path;
        this.intervalInSecond = intervalInSecond;
        this.listener = listener;
    }

    public async retrieve(): Promise<Set<string>> {
        this.status = 'reading';
        this.changedDuringScan.clear();
        const result = new Set<string>();
        await readDir(this.path, result);
        return result;
    }

    private async scan(): Promise<Set<string>> {
        try {
            const next = await this.retrieve();
            if (this.status === 'stopped') return this.current;
            // A completed move takes precedence over an older directory listing.
            for (const path of this.changedDuringScan) {
                if (this.current.has(path)) next.add(path);
                else next.delete(path);
            }
            const added = new Set([...next].filter((path) => !this.current.has(path)));
            const removed = new Set([...this.current].filter((path) => !next.has(path)));
            this.current = next;
            if (added.size || removed.size) await this.listener(added, removed);
        } catch (error) {
            logger.error('Storage scan failed', this.path, error);
        } finally {
            if (this.status !== 'stopped') {
                this.status = 'waiting';
                this.tid = setTimeout(() => void this.scan(), this.intervalInSecond * 1000);
            }
        }
        return this.current;
    }

    public start(): Promise<Set<string>> {
        return this.scan();
    }

    public stop(): void {
        if (this.status === 'stopped') return;
        clearTimeout(this.tid);
        this.status = 'stopped';
        void this.listener(new Set(), this.current);
    }

    public rename(srcPath: string, destPath: string, dest: StorageMonitor = this): Promise<void> {
        this.current.delete(srcPath);
        dest.current.add(destPath);
        if (this.status === 'reading') this.changedDuringScan.add(srcPath);
        if (dest.status === 'reading') dest.changedDuringScan.add(destPath);
        return this.listener(new Set([destPath]), new Set([srcPath]));
    }

    public getStatus() {
        return {
            size: this.current.size,
            status: this.status,
        };
    }
}
