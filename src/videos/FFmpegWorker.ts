import { basename } from 'path';
import { FFmpegWoekerStatus } from '../types';
import logger from '../utils/logger';
import FFmpeg from './FFmpeg';
import { assertWritable, currentMetaDir, locations } from './VideoLocation';

const MONITOR_INTERVAL = 10 * 1000;

export type FFmpegRequest = {
    path: string;
    options?: Record<string, string>;
};

export type ConsumeParams = FFmpegRequest & {
    name: string;
    metaDir: string;
};

export default abstract class FFmpegWorker {
    protected ffmpeg: FFmpeg;
    private queue: (FFmpegRequest & { stamp: string; key: string })[] = [];
    private waiting = new Set<string>();
    private tid: NodeJS.Timeout | undefined;
    private current: string | undefined;
    private shutdown = new AbortController();

    protected get stopped(): boolean {
        return this.shutdown.signal.aborted;
    }

    constructor(ffmpeg?: string) {
        this.ffmpeg = new FFmpeg(ffmpeg, this.shutdown.signal);
        void this.check();
    }

    // Keep ownership of in-flight jobs when the FFmpeg executable is changed.
    public setFFmpeg(ffmpeg?: string): void {
        this.ffmpeg = new FFmpeg(ffmpeg, this.shutdown.signal);
    }

    public isRunning(path: string): boolean {
        return this.current === path;
    }

    public isQueued(path: string): boolean {
        return this.waiting.has(path);
    }

    public enqueue(request: FFmpegRequest): void {
        const video = locations.get(request.path);
        if (!video || video.readOnly) return;
        if (this.current === request.path) {
            return;
        }
        if (!this.isQueued(request.path)) {
            this.queue.push({ ...request, key: video.key, stamp: video.stamp });
            this.waiting.add(request.path);
        }
    }

    public discardPending(path: string): void {
        if (this.waiting.delete(path)) {
            this.queue = this.queue.filter((request) => request.path !== path);
        }
    }

    public clearPending(): void {
        this.queue = [];
        this.waiting.clear();
    }

    protected async check(): Promise<void> {
        if (this.stopped || this.current !== undefined) {
            return;
        }
        clearTimeout(this.tid);
        const request = this.queue.shift();
        if (!request) {
            this.tid = setTimeout(() => void this.check(), MONITOR_INTERVAL);
            return;
        }

        const { path } = request;
        this.waiting.delete(path);
        this.current = path;
        try {
            const video = locations.get(path);
            if (!video || video.key !== request.key || video.stamp !== request.stamp) return;
            assertWritable(path);
            await this.consume({ ...request, name: basename(path), metaDir: currentMetaDir(path) });
        } catch (error) {
            if (!this.stopped) logger.error('Video processing failed', path, error);
        } finally {
            this.current = undefined;
            void this.check();
        }
    }

    abstract consume(request: ConsumeParams): Promise<void>;

    public stopMonitoring(): void {
        this.shutdown.abort();
        clearTimeout(this.tid);
    }

    public getStatus(): FFmpegWoekerStatus {
        return { count: this.queue.length, current: this.current ?? null };
    }
}
