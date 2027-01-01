import { lstatSync } from 'fs';
import { join } from 'path';
import { SNAPSHOT } from '../const';
import FFmpegWorker, { ConsumeParams } from './FFmpegWorker';
import { useMetaManager } from './MetaManager';
import { currentMetaDir, canWrite } from './VideoLocation';

class SnapshotManager extends FFmpegWorker {
    private saving = new Set<string>();

    public isRunning(path: string): boolean {
        return this.saving.has(path) || super.isRunning(path);
    }

    constructor(ffmpeg?: string) {
        super(ffmpeg);
    }

    async consume({ path, options }: ConsumeParams): Promise<void> {
        if (this.saving.has(path)) return;
        const meta = useMetaManager().getRequiredMeta(path);
        if (!meta) {
            return;
        }
        const snapshotPath = this.get(path, false);
        if (snapshotPath.length > 0) {
            return;
        }
        const position = options && options.position ? parseInt(options.position) : undefined;
        await this.ffmpeg.createSnapshot(path, meta, position);
    }

    /**
     * @param path Returns snapshot path if snapshot file exists.
     * Otherwize returns empty string but enqueue data processing job
     */
    public get(path: string, enqueueIfNoFile = true): string {
        const metaDir = currentMetaDir(path);
        const snapshotPath = join(metaDir, SNAPSHOT.FILE);
        if (lstatSync(snapshotPath, { throwIfNoEntry: false })?.isFile()) {
            return snapshotPath;
        }
        if (enqueueIfNoFile && canWrite(path)) {
            this.enqueue({ path });
        }
        return '';
    }

    public request(path: string, position: number): void {
        this.enqueue({ path, options: { position: String(position) } });
    }

    public async update(path: string, dataURL: string): Promise<boolean> {
        const meta = useMetaManager().getRequiredMeta(path);
        if (!meta || !canWrite(path) || this.isRunning(path)) return false;
        this.saving.add(path);
        try {
            return await this.ffmpeg.updateSnapshot(path, meta, dataURL);
        } finally {
            this.saving.delete(path);
        }
    }
}

let instance: SnapshotManager;

export const initialize = (ffmpeg?: string): void => {
    instance = new SnapshotManager(ffmpeg);
};

export const useSnapshotManager = (): SnapshotManager => {
    if (instance === undefined) {
        throw new Error('SnapshotManager is not initialized');
    }
    return instance;
};
