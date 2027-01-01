import { execFileSync } from 'child_process';
import { existsSync, renameSync, statSync } from 'fs';
import { mkdtemp, rm, readdir } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { SNAPSHOT, THUMBNAIL } from '../const';
import { AnalyzedVideo, VideoMeta } from '../types';
import { execFilePromise } from '../utils/ChildProcessUtils';
import { copyFile, mkdir, writeFile } from '../utils/fsPromises';
import logger from '../utils/logger';
import { probeVideoMeta } from './VideoIdentity';
import { currentMetaDir, locations, assertWritable } from './VideoLocation';

const withTempDir = async <T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> => {
    const dir = await mkdtemp(prefix);
    try {
        return await run(dir);
    } finally {
        await rm(dir, { recursive: true, force: true }).catch((error) => logger.warn(error));
    }
};

export const createSourceGuard = (path: string) => {
    const stale = () => Object.assign(new Error('Source video missing or changed during processing'), { code: 'ESTALE' });
    const initial = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!initial?.isFile()) {
        throw stale();
    }
    return () => {
        const current = statSync(path, { bigint: true, throwIfNoEntry: false });
        if (
            !current?.isFile() ||
            initial.dev !== current.dev ||
            initial.ino !== current.ino ||
            initial.size !== current.size ||
            initial.mtimeNs !== current.mtimeNs ||
            initial.ctimeNs !== current.ctimeNs
        ) {
            throw stale();
        }
    };
};

// Stage on the destination filesystem. Readers must never see an incomplete copy.
const generateFiles = async (path: string, signal: AbortSignal | undefined, generate: (dir: string) => Promise<string[]>, replace = true): Promise<boolean> => {
    const assertUnchanged = createSourceGuard(path);
    const binding = locations.get(path);
    const metaDir = currentMetaDir(path);
    const assertTarget = () => {
        assertUnchanged();
        if (binding) {
            assertWritable(path);
            const current = locations.get(path);
            if (current?.key !== binding.key || current.directoryId !== binding.directoryId) throw new Error('Video registration changed');
        }
    };
    assertTarget();
    try {
        return await withTempDir(join(tmpdir(), 'home-tube-'), async (work) => {
            const names = await generate(work);
            signal?.throwIfAborted();
            assertTarget();
            if (!binding) await mkdir(metaDir, { recursive: true });
            await withTempDir(join(metaDir, '.pending-'), async (stage) => {
                for (const name of names) {
                    const output = join(work, name);
                    const result = statSync(output);
                    if (!result.isFile() || result.size === 0) {
                        throw new Error(`FFmpeg produced no data for ${name}`);
                    }
                    const pending = join(stage, name);
                    await copyFile(output, pending);
                    if (statSync(pending).size !== result.size) {
                        throw new Error(`Incomplete copy of ${name}`);
                    }
                    const destination = join(metaDir, name);
                    signal?.throwIfAborted();
                    assertTarget();
                    if (replace || !existsSync(destination)) {
                        renameSync(pending, destination);
                    }
                }
            });
            return true;
        });
    } finally {
        // Never report success or failure for a different video at the same path.
        assertTarget();
    }
};

export const formatSeekTime = (positoin: number): string => {
    let sec = positoin;
    let min = 0;
    let hour = 0;
    while (sec >= 60 * 60) {
        hour++;
        sec -= 60 * 60;
    }
    while (sec >= 60) {
        min++;
        sec -= 60;
    }
    return [hour, min, sec]
        .map((num) => {
            return String(num).padStart(2, '0');
        })
        .join(':');
};

export const getThumbnailsName = (index: number): string => {
    return `thumbnails_${String(index).padStart(3, '0')}.jpg`;
};

const SUPPORTED_HEADER = 'data:image/png;base64,';
const saveDataURL = (path: string, dataURL: string) => {
    if (!dataURL.startsWith(SUPPORTED_HEADER)) {
        throw new Error('Only base64 image/png is supported');
    }
    const base64 = dataURL.slice(SUPPORTED_HEADER.length);
    return writeFile(path, base64, 'base64');
};

export default class FFmpeg {
    private ffmpeg: string;

    constructor(
        ffmpeg?: string,
        private readonly signal?: AbortSignal
    ) {
        this.ffmpeg = ffmpeg || execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    }

    private run(args: string[]) {
        return execFilePromise(this.ffmpeg, ['-nostdin', '-loglevel', 'error', ...args], this.signal);
    }

    public getMeta(path: string): VideoMeta {
        return probeVideoMeta(path, this.ffmpeg);
    }

    public createThumbnails(path: string, meta: AnalyzedVideo): Promise<boolean> {
        if (!meta.height || !meta.width || !meta.length) {
            return Promise.resolve(false);
        }
        return generateFiles(path, this.signal, async (dir) => {
            const scale = meta.width >= meta.height ? `${THUMBNAIL.SIZE}:-1` : `-1:${THUMBNAIL.SIZE}`;
            await this.run(['-i', path, '-vf', `scale=${scale},fps=1:round=up`, join(dir, '%04d.png')]);
            const length = (await readdir(dir)).filter((name) => /^\d+[.]png$/.test(name)).length;
            if (!length || Math.ceil(length / THUMBNAIL.ROW_SIZE) < Math.ceil(meta.length / 60)) throw new Error('Incomplete preview frames');
            const outputFiles: string[] = [];
            for (let i = 1; i <= length; i += THUMBNAIL.ROW_SIZE) {
                const count = Math.min(length - i + 1, THUMBNAIL.ROW_SIZE);
                const args: string[] = [];
                for (let n = 0; n < count; n++) {
                    args.push('-i', join(dir, `${String(i + n).padStart(4, '0')}.png`));
                }
                if (count > 1) {
                    args.push('-filter_complex', `hstack=inputs=${count}`);
                }
                const name = getThumbnailsName(outputFiles.length);
                await this.run([...args, '-qscale', String(THUMBNAIL.JPEG_QUALITY), join(dir, name)]);
                outputFiles.push(name);
            }
            return outputFiles;
        });
    }

    private renderSnapshot(path: string, meta: AnalyzedVideo, options: { seekTime: number } | { dataURL: string }): Promise<boolean> {
        const manual = 'dataURL' in options;
        return generateFiles(
            path,
            this.signal,
            async (dir) => {
                const scale = meta.width >= meta.height ? `${SNAPSHOT.SIZE}:-1` : `-1:${SNAPSHOT.SIZE}`;
                const args: string[] = [];
                if (manual) {
                    const input = join(dir, SNAPSHOT.TMP_PNG_FILE);
                    await saveDataURL(input, options.dataURL);
                    args.push('-i', input);
                } else {
                    args.push('-skip_frame', 'nokey', '-i', path, '-ss', formatSeekTime(options.seekTime));
                }
                await this.run([...args, '-vf', `scale=${scale}`, '-frames:v', '1', '-qscale', String(SNAPSHOT.JPEG_QUALITY), join(dir, SNAPSHOT.FILE)]);
                return [SNAPSHOT.FILE];
            },
            manual
        );
    }

    public createSnapshot(path: string, meta: AnalyzedVideo, position?: number): Promise<boolean> {
        if (!meta.height || !meta.width || !meta.length) {
            return Promise.resolve(false);
        }
        return this.renderSnapshot(path, meta, { seekTime: position ?? Math.floor(meta.length / 2) });
    }

    public updateSnapshot(path: string, meta: AnalyzedVideo, dataURL: string): Promise<boolean> {
        return this.renderSnapshot(path, meta, { dataURL });
    }
}
