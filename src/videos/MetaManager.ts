import { lstatSync, readFileSync } from 'fs';
import { join } from 'path';
import { isRequiredVideoMeta, VideoMeta } from '../types';
import { writeJson } from '../utils/atomicWrite';
import { readFile } from '../utils/fsPromises';
import logger from '../utils/logger';
import { parsePath } from '../utils/PathUtils';
import FFmpegWorker, { ConsumeParams } from './FFmpegWorker';
import { useMp4Manager } from './Mp4Manager';
import { usePropertiesManager } from './PropertiesManager';
import { useSnapshotManager } from './SnapshotManager';
import { useThumbnailsManager } from './ThumbnailsManager';
import { useVideoCollection } from './VideoCollection';

const META_FILE = 'meta.json';

const indexMeta = (path: string, meta: VideoMeta): void => {
    useVideoCollection().updateMeta({ path }, meta);
    useThumbnailsManager().get(path, 0);
    useSnapshotManager().get(path);
};

class MetaManager extends FFmpegWorker {
    private loading = new Map<string, Promise<VideoMeta>>();

    public isRunning(path: string): boolean {
        return this.loading.has(path) || super.isRunning(path);
    }

    async consume({ path, metaDir }: ConsumeParams): Promise<void> {
        const meta = this.ffmpeg.getMeta(path);
        writeJson(join(metaDir, META_FILE), meta);
        indexMeta(path, meta);
    }

    public get(path: string, enqueueIfNoMetaData = true): Promise<VideoMeta> {
        const pending = this.loading.get(path);
        if (pending) return pending;
        const read = this.load(path, enqueueIfNoMetaData).finally(() => this.loading.delete(path));
        this.loading.set(path, read);
        return read;
    }

    private async load(path: string, enqueueIfNoMetaData: boolean): Promise<VideoMeta> {
        const { name, metaDir } = parsePath(path);
        let meta: VideoMeta = { name };
        try {
            const data = await readFile(join(metaDir, META_FILE));
            if (this.stopped) return meta;
            meta = { ...JSON.parse(data.toString()), name };
            indexMeta(path, meta);
        } catch (error) {
            if (this.stopped) return meta;
            if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') {
                if (enqueueIfNoMetaData) this.enqueue({ path });
            } else {
                logger.error('Failed to read video metadata', path, error);
            }
        }
        // Resume interrupted conversions even when meta.json has not been generated yet.
        try {
            const { mp4 } = usePropertiesManager().get(path);
            if (mp4 === 'processing' || mp4 === 'queued') useMp4Manager().enqueue({ path });
        } catch (error) {
            logger.error('Failed to load video properties or resume conversion', path, error);
        }
        return meta;
    }

    private readMeta(path: string): VideoMeta | undefined {
        const file = join(parsePath(path).metaDir, META_FILE);
        if (!lstatSync(file, { throwIfNoEntry: false })) return;
        try {
            return JSON.parse(readFileSync(file, 'utf8')) as VideoMeta;
        } catch (error) {
            // Generated metadata may still be awaiting re-probing after an interrupted write.
            if (error instanceof SyntaxError) return;
            throw error;
        }
    }

    public getRequiredMeta(path: string): Required<VideoMeta> | undefined {
        const meta = this.readMeta(path);
        if (meta && isRequiredVideoMeta(meta)) {
            return { ...meta, name: parsePath(path).name };
        }
    }

    public rename(path: string): void {
        const meta = this.readMeta(path);
        const { name, metaDir } = parsePath(path);
        if (meta && meta.name !== name) {
            writeJson(join(metaDir, META_FILE), { ...meta, name });
        }
    }
}

let instance: MetaManager;

export const initialize = (ffmpeg?: string): void => {
    instance = new MetaManager(ffmpeg);
};

export const useMetaManager = (): MetaManager => {
    if (instance === undefined) {
        throw new Error('MetaManager is not initialized');
    }
    return instance;
};
