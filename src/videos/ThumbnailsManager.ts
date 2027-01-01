import { lstatSync, lutimesSync, readdirSync } from 'fs';
import { join } from 'path';
import { getThumbnailsName } from './FFmpeg';
import FFmpegWorker, { ConsumeParams } from './FFmpegWorker';
import { useMetaManager } from './MetaManager';
import { currentMetaDir, canWrite, locations, VideoLocation, assertWritable } from './VideoLocation';

const getThumbnailsPath = (metaDir: string, minute: number): string => {
    return join(metaDir, getThumbnailsName(minute));
};

class ThumbnailsManager extends FFmpegWorker {
    private invalid = new Set<string>();

    private available(path: string, metaDir: string, minute: number): boolean {
        const file = lstatSync(getThumbnailsPath(metaDir, minute), { throwIfNoEntry: false });
        if (!file?.isFile() || !file.size || this.invalid.has(locations.get(path)?.key ?? metaDir)) return false;
        const video = locations.get(path);
        // If the server was stopped during regeneration, never serve a preview
        // made before the current source. Legacy images are always read-only.
        return !video?.id || (file.mtimeMs > 0 && file.mtime.getTime() >= (video.meta?.mtime ?? 0));
    }

    public invalidate({ key, path, metaDir, meta }: VideoLocation): void {
        assertWritable(path);
        this.invalid.add(key);
        // Some optimizers preserve the source mtime. Expire derived previews
        // before saving the refreshed meta.json so a restart cannot revive a
        // stale JPEG. Leave snapshot.jpg and non-cache files untouched.
        for (const name of readdirSync(metaDir)) {
            if (!/^thumbnails_[0-9]{3,}\.jpg$/.test(name)) continue;
            const target = join(metaDir, name);
            const file = lstatSync(target);
            if (!file.isFile() || file.nlink !== 1) throw new Error('Expected a regular preview without links');
            if (file.mtime.getTime() > 0 && file.mtime.getTime() >= (meta?.mtime ?? 0)) lutimesSync(target, file.atime, 0);
        }
    }

    constructor(ffmpeg?: string) {
        super(ffmpeg);
    }

    async consume({ path, metaDir }: ConsumeParams): Promise<void> {
        const metaManager = useMetaManager();
        const meta = metaManager.getRequiredMeta(path);
        if (!meta) {
            return;
        }
        const minutes = Math.ceil(meta.length / 60);
        let existsAll = true;
        for (let minute = 0; minute < minutes; minute++) {
            if (!this.available(path, metaDir, minute)) {
                existsAll = false;
                break;
            }
        }
        if (existsAll) {
            return;
        }
        if (await this.ffmpeg.createThumbnails(path, meta)) this.invalid.delete(locations.get(path)?.key ?? metaDir);
    }

    /**
     * Returns thumbnails path if thumbnails file exists.
     * Otherwize returns empty string but enqueue data processing job (when minute === 0)
     */
    public get(path: string, minute: number, enqueueIfNoFile = true): string {
        const metaDir = currentMetaDir(path);
        const thumbnailsPath = getThumbnailsPath(metaDir, minute);
        const length = locations.get(path)?.meta?.length;
        if (length !== undefined && minute >= Math.ceil(length / 60)) return '';
        if (this.available(path, metaDir, minute)) {
            return thumbnailsPath;
        }
        if (minute === 0 && enqueueIfNoFile && canWrite(path)) {
            this.enqueue({ path });
        }
        return '';
    }
}

let instance: ThumbnailsManager;

export const initialize = (ffmpeg?: string): void => {
    instance = new ThumbnailsManager(ffmpeg);
};

export const useThumbnailsManager = (): ThumbnailsManager => {
    if (instance === undefined) {
        throw new Error('ThumbnailsManager is not initialized');
    }
    return instance;
};
