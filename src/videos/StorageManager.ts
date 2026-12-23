import { existsSync, linkSync, lstatSync, mkdirSync, renameSync, unlinkSync } from 'fs';
import { dirname, isAbsolute, join, relative, sep } from 'path';
import { META_DIR } from '../const';
import { StorageStatus } from '../types';
import logger from '../utils/logger';
import { parsePath } from '../utils/PathUtils';
import { sha256 } from '../utils/StringUtils';
import { discardPendingPreviews, isVideoBusy } from './FFmpegWorkersManager';
import { useMetaManager } from './MetaManager';
import StorageMonitor, { StorageListener } from './StorageMonitor';
import { useVideoCollection } from './VideoCollection';

const MONITOR_INTERVAL = 10 * 60; // 10 mins

export type StorageManagerErrorCode = 'ENOENT' | 'EEXIST' | 'EBUSY';

export type StorageManagerError = Error & { code: StorageManagerErrorCode };

const createStorageManagerError = (message: string, code: StorageManagerErrorCode): StorageManagerError => {
    const error = new Error(message) as StorageManagerError;
    error.code = code;
    return error;
};

class StorageManager {
    private monitorMap = new Map<string, StorageMonitor>();

    public add(path: string, storageListener: StorageListener): void {
        logger.debug('StorageManager.add', path);
        if (this.monitorMap.has(path)) {
            return;
        }
        const monitor = new StorageMonitor(path, MONITOR_INTERVAL, storageListener);
        this.monitorMap.set(path, monitor);
        monitor.start();
    }

    public remove(path: string) {
        logger.debug('StorageManager.remove', path);
        if (!this.monitorMap.has(path)) {
            return;
        }
        this.monitorMap.get(path)?.stop();
        this.monitorMap.delete(path);
    }

    public getStatus(): StorageStatus {
        return Array.from(this.monitorMap.entries())
            .sort(([leftPath], [rightPath]) => {
                return leftPath.localeCompare(rightPath);
            })
            .reduce((status, [path, storageMonitor]) => {
                status[path] = storageMonitor.getStatus();
                return status;
            }, {} as StorageStatus);
    }

    public async rename(srcPath: string, destPath: string): Promise<void> {
        if (!existsSync(srcPath)) {
            throw createStorageManagerError(`${srcPath} does't exist`, 'ENOENT');
        }
        if (
            srcPath.normalize() === destPath.normalize() ||
            lstatSync(destPath, { throwIfNoEntry: false }) ||
            useVideoCollection().find({ key: sha256(destPath.normalize()) }).size > 0
        ) {
            throw createStorageManagerError(`${destPath} exists already`, 'EEXIST');
        }
        const srcMonitor = this.getMonitor(srcPath);
        const destMonitor = this.getMonitor(destPath);
        if (!srcMonitor) {
            throw createStorageManagerError(`srcMonitor not found: ${srcPath}`, 'ENOENT');
        }
        if (!destMonitor) {
            throw createStorageManagerError(`destMonitor not found: ${destPath}`, 'ENOENT');
        }

        if (isVideoBusy(srcPath) || isVideoBusy(destPath)) {
            throw createStorageManagerError('Video processing in progress', 'EBUSY');
        }

        this.renameFileAndMetaDir(srcPath, destPath);
        discardPendingPreviews(srcPath);
        discardPendingPreviews(destPath);
        return srcMonitor.rename(srcPath, destPath, destMonitor);
    }

    /**
     * Moves a video file to a new location along with its metadata.
     * Internally this reuses {@ link rename} as moving requires the same logic.
     */
    public async move(srcPath: string, destPath: string): Promise<void> {
        return this.rename(srcPath, destPath);
    }

    private getMonitor(videoPath: string): StorageMonitor | undefined {
        const monitors = Array.from(this.monitorMap.entries())
            .filter(([path]) => {
                const local = relative(path, videoPath);
                const parts = local.split(sep);
                if (!local || isAbsolute(local) || parts[0] === '..' || parts.includes(META_DIR)) {
                    return false;
                }
                // Only accept directories the scanner itself can descend into.
                let dir = path;
                for (const part of parts.slice(0, -1)) {
                    dir = join(dir, part);
                    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
                }
                return join(path, local) === join(videoPath);
            })
            .map((entry) => entry[1]);
        if (monitors.length === 0) {
            return undefined;
        } else if (monitors.length > 1) {
            console.warn(`Found multiple StorageMonitors: ${videoPath}`);
        }
        return monitors[0];
    }

    public renameFileAndMetaDir(srcPath: string, destPath: string) {
        const { metaDir: srcMetaDir } = parsePath(srcPath);
        const { metaDir: destMetaDir } = parsePath(destPath);

        const source = lstatSync(srcPath, { bigint: true });
        const metadata = lstatSync(srcMetaDir, { throwIfNoEntry: false });
        if (!source.isFile() || (metadata && !metadata.isDirectory())) {
            throw new Error('Unexpected video or metadata file type');
        }
        const requireFree = (dir: string) => {
            if (lstatSync(dir, { throwIfNoEntry: false })) {
                throw createStorageManagerError(`${dir} exists already`, 'EEXIST');
            }
        };
        requireFree(destMetaDir);
        const verifyVideo = (path: string) => {
            const file = lstatSync(path, { bigint: true });
            if (source.dev !== file.dev || source.ino !== file.ino) {
                throw new Error('Video changed while moving');
            }
        };

        // A hard link reserves the destination without replacing a file. EXDEV and
        // unsupported filesystems fail before any metadata is touched.
        linkSync(srcPath, destPath);
        let moved = false;
        let renamed = false;
        try {
            if (metadata) {
                mkdirSync(dirname(destMetaDir), { recursive: true });
                requireFree(destMetaDir);
                renameSync(srcMetaDir, destMetaDir);
                moved = true;
                useMetaManager().rename(destPath);
                renamed = true;
            }
            verifyVideo(srcPath);
            verifyVideo(destPath);
            unlinkSync(srcPath);
        } catch (error) {
            try {
                verifyVideo(srcPath);
                verifyVideo(destPath);
                if (moved) {
                    requireFree(srcMetaDir);
                    renameSync(destMetaDir, srcMetaDir);
                    if (renamed) useMetaManager().rename(srcPath);
                }
                unlinkSync(destPath);
            } catch (rollbackError) {
                logger.error('Incomplete video move. Inspect both paths before retrying', srcPath, destPath, rollbackError);
                throw new AggregateError([error, rollbackError], 'Could not roll back video move', { cause: rollbackError });
            }
            throw error;
        }
    }

    public stopAllMonitors() {
        Array.from(this.monitorMap.entries()).forEach((entry) => {
            entry[1].stop();
        });
        this.monitorMap.clear();
    }
}

const instance = new StorageManager();

export const useStorageManager = () => {
    return instance;
};
