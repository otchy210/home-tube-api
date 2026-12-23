import { execFileSync, spawnSync } from 'child_process';
import { existsSync, renameSync, statSync } from 'fs';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { CONVERTED_MP4, SNAPSHOT, THUMBNAIL } from '../const';
import { VideoMeta } from '../types';
import { execFilePromise } from '../utils/ChildProcessUtils';
import { copyFile, mkdir, writeFile } from '../utils/fsPromises';
import logger from '../utils/logger';
import { parsePath } from '../utils/PathUtils';
import { formatTimeInSecond } from '../utils/TimeUtils';

const withTempDir = async <T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> => {
    const dir = await mkdtemp(prefix);
    try {
        return await run(dir);
    } finally {
        await rm(dir, { recursive: true, force: true }).catch((error) => logger.warn(error));
    }
};

export const createSourceGuard = (path: string) => {
    const stale = () => Object.assign(new Error('Source video missing or changed during conversion'), { code: 'ESTALE' });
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
    const { metaDir } = parsePath(path);
    try {
        return await withTempDir(join(tmpdir(), 'home-tube-'), async (work) => {
            const names = await generate(work);
            signal?.throwIfAborted();
            assertUnchanged();
            await mkdir(metaDir, { recursive: true });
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
                    assertUnchanged();
                    if (replace || !existsSync(destination)) {
                        renameSync(pending, destination);
                    }
                }
            });
            return true;
        });
    } finally {
        // Never report success or failure for a different video at the same path.
        assertUnchanged();
    }
};

const parseMetaDuration = (line: string): { duration: string; length: number } => {
    const duration = line.trim().split(' ')[1].split(',')[0];
    const [hours, mins, secs] = duration.split(':');
    const length = parseInt(hours) * 3600 + parseInt(mins) * 60 + parseFloat(secs);
    return { duration: formatTimeInSecond(length), length };
};

const parseMetaVideo = (line: string): { vcodec: string; width: number; height: number } => {
    const vcodec = line.trim().split(' ')[3];
    const match = /, ([\d]{2,4})x([\d]{2,4})/.exec(line) as RegExpExecArray;
    const width = parseInt(match[1]);
    const height = parseInt(match[2]);
    return { vcodec, width, height };
};

const parseMetaAudio = (line: string): { acodec: string } => {
    const acodec = line.trim().split(' ')[3];
    return { acodec };
};

const getMetaStats = (path: string) => {
    const stats = statSync(path);
    const fileSize = stats.size;
    const mtime = stats.mtime.getTime();
    return {
        fileSize,
        mtime,
    };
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
        // Probing with no output file writes the stream metadata to stderr and exits with status 1.
        const probe = spawnSync(this.ffmpeg, ['-nostdin', '-i', path], { encoding: 'utf8' });
        if (probe.error) {
            throw probe.error;
        }
        let metaDuration = {};
        let metaVideo = {};
        let metaAudio = {};
        probe.stderr.split('\n').forEach((line) => {
            if (line.includes('  Duration: ')) {
                metaDuration = parseMetaDuration(line);
            } else if (line.includes(': Video: ')) {
                metaVideo = parseMetaVideo(line);
            } else if (line.includes(': Audio: ')) {
                metaAudio = parseMetaAudio(line);
            }
        });
        const metaStats = getMetaStats(path);
        const name = basename(path);
        return { name, ...metaDuration, ...metaVideo, ...metaAudio, ...metaStats };
    }

    public createThumbnails(path: string, meta: Required<VideoMeta>): Promise<boolean> {
        if (!meta.height || !meta.width || !meta.length) {
            return Promise.resolve(false);
        }
        const length = Math.floor(meta.length);
        return generateFiles(path, this.signal, async (dir) => {
            const scale = meta.width >= meta.height ? `${THUMBNAIL.SIZE}:-1` : `-1:${THUMBNAIL.SIZE}`;
            await this.run(['-i', path, '-vf', `scale=${scale},fps=1`, join(dir, '%04d.png')]);
            const outputFiles: string[] = [];
            for (let i = 1; i < length; i += THUMBNAIL.ROW_SIZE) {
                const count = Math.min(length - i, THUMBNAIL.ROW_SIZE);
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

    private renderSnapshot(path: string, meta: Required<VideoMeta>, options: { seekTime: number } | { dataURL: string }): Promise<boolean> {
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

    public createSnapshot(path: string, meta: Required<VideoMeta>, position?: number): Promise<boolean> {
        if (!meta.height || !meta.width || !meta.length) {
            return Promise.resolve(false);
        }
        return this.renderSnapshot(path, meta, { seekTime: position ?? Math.floor(meta.length / 2) });
    }

    public updateSnapshot(path: string, meta: Required<VideoMeta>, dataURL: string): Promise<boolean> {
        return this.renderSnapshot(path, meta, { dataURL });
    }

    public convertToMp4(path: string): Promise<boolean> {
        return generateFiles(path, this.signal, async (dir) => {
            await this.run(['-i', path, '-vf', 'bwdif=0:-1:1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(dir, CONVERTED_MP4)]);
            return [CONVERTED_MP4];
        });
    }
}
