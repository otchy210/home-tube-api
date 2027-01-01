import { linkSync, lstatSync, mkdirSync, renameSync, unlinkSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'path';
import { META_DIR } from '../const';
import { AppConfig, StorageStatus } from '../types';
import logger from '../utils/logger';
import { discardPendingPreviews, isVideoBusy } from './FFmpegWorkersManager';
import { useMetaManager } from './MetaManager';
import { usePropertiesManager } from './PropertiesManager';
import { useSnapshotManager } from './SnapshotManager';
import StorageMonitor, { readDir, ScanResult } from './StorageMonitor';
import { useThumbnailsManager } from './ThumbnailsManager';
import { useVideoCollection } from './VideoCollection';
import {
    canWrite,
    assertWritable,
    directoryId,
    isCurrent,
    locate,
    locations,
    metadataPath,
    rootAvailable,
    sourceStamp,
    VideoLocation,
    writable,
} from './VideoLocation';

const fail = (code: string, message: string) => Object.assign(new Error(message), { code });

class StorageManager {
    private monitor?: StorageMonitor;
    private initialScan?: Promise<void>;
    private destinations = new Map<string, string>();

    public configure(config: AppConfig): void {
        this.stopAllMonitors();
        const roots = [...new Set(config.storages.filter((s) => s.enabled).map((s) => s.path))];
        if (!roots.length) return;
        this.monitor = new StorageMonitor(roots, config.ffmpeg, (result) => this.publish(result));
        this.initialScan = this.rescan();
    }

    public async ready(): Promise<void> {
        while (this.initialScan) {
            const scan = this.initialScan;
            await scan;
            if (this.initialScan === scan) this.initialScan = undefined;
        }
    }

    public rescan(): Promise<void> {
        const scan = this.monitor?.scan() ?? Promise.resolve();
        if (this.initialScan) this.initialScan = scan;
        return scan;
    }

    public getStatus(): StorageStatus {
        return this.monitor?.getStatus() ?? {};
    }
    public getScanStatus() {
        return this.monitor?.getScanStatus() ?? { count: 0, current: null };
    }

    public canReceive(root: string): boolean {
        try {
            return (
                !this.monitor?.reading &&
                this.destinations.has(root) &&
                this.destinations.get(root) === directoryId(root) &&
                rootAvailable(root) &&
                writable(root)
            );
        } catch {
            return false;
        }
    }

    private clear(): void {
        if (locations.size) discardPendingPreviews();
        locations.clear();
        useVideoCollection().clear();
        this.destinations.clear();
    }

    public stopAllMonitors(): void {
        this.monitor?.stop();
        this.monitor = undefined;
        this.initialScan = undefined;
        this.clear();
    }

    // Synchronous publication prevents requests from observing a partial set of IDs.
    private publish({ videos, blocked }: ScanResult): void {
        const previous = new Map(locations);
        this.clear();
        for (const video of videos) {
            const { path, root } = video;
            try {
                if (!isCurrent(video)) throw new Error('Video changed before indexing');
                this.index(video, previous.get(path));
                if (!blocked.has(root)) this.destinations.set(root, directoryId(root)!);
            } catch (error) {
                locations.delete(path);
                useVideoCollection().remove(path);
                blocked.add(root);
                this.destinations.delete(root);
                logger.warn('Could not index video', path, error);
            }
        }
    }

    private index(video: VideoLocation, previous?: VideoLocation): void {
        const { path, key, readOnly } = video;
        const collection = useVideoCollection();
        locations.set(path, video);
        const properties = usePropertiesManager().get(path);
        const manager = useMetaManager();
        const meta = manager.get(path);
        if (!readOnly) {
            const replaced = previous?.key === key && previous.stamp !== video.stamp;
            manager.refresh(video, replaced, () => useThumbnailsManager().invalidate(video));
            useSnapshotManager().get(path);
            useThumbnailsManager().get(path, 0);
        }
        collection.add(path, key, readOnly);
        collection.updateMeta({ path }, meta);
        collection.updateProperties({ path }, properties);
    }

    private destinationRoot(path: string): string {
        for (const root of this.destinations.keys()) {
            const local = relative(root, path);
            if (!local || isAbsolute(local) || join(root, local) !== path) continue;
            const parts = local.split(sep);
            if (parts[0] === '..' || parts.some((part) => part.toLowerCase() === META_DIR)) continue;
            let dir = root;
            for (const part of parts.slice(0, -1)) {
                dir = join(dir, part);
                if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw fail('EROFS', 'Invalid destination directory');
            }
            if (this.canReceive(root) && writable(dir)) return root;
        }
        throw fail('EROFS', 'Destination is not a writable migrated root');
    }

    private async checkDestination(root: string): Promise<void> {
        // A removable drive or an entire directory can change between scans.
        // Compare the complete membership and identities without writing to it.
        const paths = new Set<string>();
        const folders = new Set<string>();
        try {
            await readDir(root, paths, folders);
        } catch (error) {
            throw Object.assign(new Error('Cannot verify destination', { cause: error }), { code: 'EROFS' });
        }
        if (!this.canReceive(root) || !paths.size || paths.size !== this.getStatus()[root]?.size) throw fail('EROFS', 'Storage changed. Rescan before moving.');
        for (const path of paths) {
            const record = locations.get(path);
            if (!record || record.root !== root || !canWrite(path) || !folders.delete(record.metaDir)) throw fail('EROFS', 'Unconfirmed destination');
        }
        if (folders.size) throw fail('EROFS', 'Unpaired metadata at destination');
    }

    public async move(srcPath: string, destPath: string): Promise<void> {
        return this.rename(srcPath, destPath);
    }

    public async rename(srcPath: string, destPath: string): Promise<void> {
        if (!lstatSync(srcPath, { throwIfNoEntry: false })) throw fail('ENOENT', 'Source is missing');
        if (
            srcPath.normalize() === destPath.normalize() ||
            lstatSync(destPath, { throwIfNoEntry: false }) ||
            [...locations.keys()].some((path) => path.normalize() === destPath.normalize())
        ) {
            throw fail('EEXIST', 'Destination already exists');
        }
        if (this.monitor?.reading) throw fail('EBUSY', 'Storage scan in progress');
        const source = locations.get(srcPath);
        if (!this.monitor || !source?.id) throw fail('EROFS', 'Not a registered source');
        assertWritable(srcPath);
        const destination = dirname(srcPath) === dirname(destPath) ? source.root : this.destinationRoot(destPath);
        if (dirname(srcPath) !== dirname(destPath)) {
            await this.checkDestination(destination);
            if (this.monitor.reading || locations.get(srcPath) !== source || this.destinationRoot(destPath) !== destination)
                throw fail('EBUSY', 'Library changed during move');
            assertWritable(srcPath);
        }
        if (isVideoBusy(srcPath) || isVideoBusy(destPath)) throw fail('EBUSY', 'Video processing in progress');
        try {
            this.renameFileAndMetaDir(srcPath, destPath, source.id);
        } catch (error) {
            // Linking and rolling back changes ctime even when the source is intact.
            if (!isCurrent(source)) await this.rescan();
            throw error;
        }
        discardPendingPreviews(srcPath);
        locations.delete(srcPath);
        useVideoCollection().remove(srcPath);
        this.monitor.moved(source.root, destination);
        if (!this.getStatus()[source.root].size) this.destinations.delete(source.root);
        const meta = source.meta && { ...source.meta, name: basename(destPath) };
        this.index(locate(destination, destPath, sourceStamp(destPath), source.id, meta));
    }

    public renameFileAndMetaDir(srcPath: string, destPath: string, id: string): void {
        const srcMetaDir = metadataPath(srcPath, id);
        const destMetaDir = metadataPath(destPath, id);
        const source = lstatSync(srcPath, { bigint: true });
        const originalDir = directoryId(srcMetaDir);
        const parent = dirname(destMetaDir);
        if (!source.isFile() || source.nlink !== 1n || !originalDir) throw new Error('Unexpected video or metadata file type');
        directoryId(parent);
        const requireFree = (dir: string) => {
            if (lstatSync(dir, { throwIfNoEntry: false })) throw fail('EEXIST', 'Metadata destination exists');
        };
        const changeParent = srcMetaDir !== destMetaDir;
        if (changeParent) requireFree(destMetaDir);
        requireFree(metadataPath(destPath));
        const verifyVideo = (path: string) => {
            const file = lstatSync(path, { bigint: true });
            if (source.dev !== file.dev || source.ino !== file.ino) throw new Error('Video changed while moving');
        };

        // The hard link reserves the destination. Cross-device moves fail
        // before either the source or its sidecar directory is changed.
        linkSync(srcPath, destPath);
        let moved = false;
        let renamed = false;
        try {
            if (changeParent) {
                mkdirSync(parent, { recursive: true });
                directoryId(parent);
                requireFree(destMetaDir);
                renameSync(srcMetaDir, destMetaDir);
                moved = true;
            }
            if (directoryId(destMetaDir) !== originalDir) throw new Error('Metadata changed while moving');
            useMetaManager().rename(destPath, destMetaDir);
            renamed = true;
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
                }
                if (renamed) useMetaManager().rename(srcPath, srcMetaDir);
                unlinkSync(destPath);
            } catch (rollbackError) {
                logger.error('Incomplete video move. Inspect both paths before retrying', srcPath, destPath, rollbackError);
                throw new AggregateError([error, rollbackError], 'Could not roll back video move', { cause: rollbackError });
            }
            throw error;
        }
    }
}
const instance = new StorageManager();
export const useStorageManager = () => instance;
