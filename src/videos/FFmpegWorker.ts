import { FFmpegWoekerStatus } from '../types';
import { mkdir } from '../utils/fsPromises';
import logger from '../utils/logger';
import { parsePath } from '../utils/PathUtils';
import FFmpeg from './FFmpeg';

const MONITOR_INTERVAL = 10 * 1000;

export type FFmpegRequest = {
    path: string;
    options?: Record<string, string>;
    assertSource?: () => void;
};

export type ConsumeParams = FFmpegRequest & {
    name: string;
    metaDir: string;
};

export default abstract class FFmpegWorker {
    protected ffmpeg: FFmpeg;
    private queue: FFmpegRequest[] = [];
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

    public enqueue(request: FFmpegRequest): string {
        if (this.current === request.path) {
            return 'processing';
        }
        if (!this.isQueued(request.path)) {
            this.queue.push(request);
            this.waiting.add(request.path);
        }
        return 'queued';
    }

    public discardPending(path: string): void {
        if (this.waiting.delete(path)) {
            this.queue = this.queue.filter((request) => request.path !== path);
        }
    }

    public getQueue(): FFmpegRequest[] {
        return this.queue.slice();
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
            const { name, metaDir } = parsePath(path);
            request.assertSource?.();
            await mkdir(metaDir, { recursive: true });
            if (this.stopped) return;
            request.assertSource?.();
            await this.consume({ ...request, name, metaDir });
        } catch (error) {
            if (this.stopped) return;
            logger.error('Video processing failed', path, error);
            try {
                request.assertSource?.();
                this.onFailure?.(path, error);
            } catch (updateError) {
                logger.error('Could not save the failed job status', path, updateError);
            }
        } finally {
            this.current = undefined;
            void this.check();
        }
    }

    protected onFailure?(path: string, error: unknown): void;

    abstract consume(request: ConsumeParams): Promise<void>;

    public stopMonitoring(): void {
        this.shutdown.abort();
        clearTimeout(this.tid);
    }

    public getStatus(): FFmpegWoekerStatus {
        return { count: this.queue.length, current: this.current ?? null };
    }
}
