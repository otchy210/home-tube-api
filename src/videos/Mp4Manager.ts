import { VideoConverterStatus } from '../types';
import { createSourceGuard } from './FFmpeg';
import FFmpegWorker, { ConsumeParams, FFmpegRequest } from './FFmpegWorker';
import { hasConvertedVideo, usePropertiesManager } from './PropertiesManager';

class Mp4Manager extends FFmpegWorker {
    public enqueue(request: FFmpegRequest): string {
        const { path } = request;
        if (this.isRunning(path)) return 'processing';
        if (this.isQueued(path)) return 'queued';

        const manager = usePropertiesManager();
        const properties = manager.get(path);
        if (properties.mp4 === 'available') return 'available';

        const assertSource = createSourceGuard(path);
        if (properties.mp4 !== 'queued') {
            manager.update(path, { ...properties, mp4: 'queued' });
        }
        return super.enqueue({ ...request, assertSource });
    }

    private setStatus(path: string, mp4: VideoConverterStatus): void {
        // A user may have edited the tags or rating during conversion.
        const manager = usePropertiesManager();
        manager.update(path, { ...manager.get(path), mp4 });
    }

    async consume({ path, metaDir }: ConsumeParams): Promise<void> {
        this.setStatus(path, 'processing');
        if (!(await this.ffmpeg.convertToMp4(path)) || !hasConvertedVideo(metaDir)) {
            throw new Error('Converted video missing or empty');
        }
        if (!this.stopped) this.setStatus(path, 'available');
    }

    protected onFailure(path: string, error: unknown): void {
        if ((error as NodeJS.ErrnoException)?.code !== 'ESTALE') {
            this.setStatus(path, 'unavailable');
        }
    }
}

let instance: Mp4Manager;

export const initialize = (ffmpeg?: string): void => {
    instance = new Mp4Manager(ffmpeg);
};

export const useMp4Manager = (): Mp4Manager => {
    if (instance === undefined) {
        throw new Error('Mp4Manager is not initialized');
    }
    return instance;
};
