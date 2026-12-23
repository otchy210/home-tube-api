import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { CONVERTED_MP4, SNAPSHOT } from '../const';
import { isRequiredVideoMeta } from '../types';
import * as childProcess from '../utils/ChildProcessUtils';
import * as files from '../utils/fsPromises';
import { parsePath } from '../utils/PathUtils';
import FFmpeg, { formatSeekTime } from './FFmpeg';

jest.setTimeout(10000);

describe('formatSeekTime', () => {
    it('works', () => {
        expect(formatSeekTime(0)).toBe('00:00:00');
        expect(formatSeekTime(1)).toBe('00:00:01');
        expect(formatSeekTime(59)).toBe('00:00:59');
        expect(formatSeekTime(60)).toBe('00:01:00');
        expect(formatSeekTime(60 * 60 - 1)).toBe('00:59:59');
        expect(formatSeekTime(60 * 60)).toBe('01:00:00');
        expect(formatSeekTime(60 * 60 * 99 + 60 * 59 + 59)).toBe('99:59:59');
    });
});
describe('FFmpeg', () => {
    const ffmpeg = new FFmpeg();
    describe('getMeta', () => {
        it('works', () => {
            const path1 = 'test/storage1/test-movie.mp4';
            const mtime1 = statSync(path1).mtime.getTime();
            expect(ffmpeg.getMeta(path1)).toStrictEqual({
                acodec: 'aac',
                vcodec: 'h264',
                duration: '0:03',
                fileSize: 1504413,
                height: 1080,
                length: 3.05,
                mtime: mtime1,
                name: 'test-movie.mp4',
                width: 1920,
            });

            const path2 = 'test/storage1/test-movie.avi';
            const mtime2 = statSync(path2).mtime.getTime();
            expect(ffmpeg.getMeta(path2)).toStrictEqual({
                acodec: 'mp3',
                vcodec: 'mpeg4',
                duration: '0:03',
                fileSize: 1468780,
                height: 1080,
                length: 3.1,
                mtime: mtime2,
                name: 'test-movie.avi',
                width: 1920,
            });

            const path3 = 'test/storage1/test-movie.wmv';
            const mtime3 = statSync(path3).mtime.getTime();
            expect(ffmpeg.getMeta(path3)).toStrictEqual({
                acodec: 'wmav2',
                vcodec: 'msmpeg4v3',
                duration: '0:03',
                fileSize: 1454572,
                height: 1080,
                length: 3.14,
                mtime: mtime3,
                name: 'test-movie.wmv',
                width: 1920,
            });
        });
    });

    describe('output files', () => {
        const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQAQAAAAA3iMLMAAAAEklEQVR4AWPg50egDx/gCJc4ACpfD/HR6M3qAAAAAElFTkSuQmCC';
        let root: string;
        let path: string;
        let metaDir: string;
        let converted: string;
        let snapshot: string;

        beforeEach(() => {
            root = mkdtempSync(join(tmpdir(), 'video-test-'));
            path = join(root, 'sample "video" $5.wmv');
            copyFileSync('test/storage1/test-movie.wmv', path);
            metaDir = parsePath(path).metaDir;
            converted = join(metaDir, CONVERTED_MP4);
            snapshot = join(metaDir, SNAPSHOT.FILE);
        });

        afterEach(() => {
            jest.restoreAllMocks();
            rmSync(root, { recursive: true, force: true });
        });

        const meta = () => {
            const result = ffmpeg.getMeta(path);
            if (!isRequiredVideoMeta(result)) {
                throw new Error('Missing test metadata');
            }
            return result;
        };

        it('rejects a real FFmpeg failure without publishing an MP4', async () => {
            writeFileSync(path, 'invalid input');
            await expect(ffmpeg.convertToMp4(path)).rejects.toBeDefined();
            expect(existsSync(converted)).toBe(false);
        });

        it('creates thumbnails for a quoted filename', async () => {
            await expect(ffmpeg.createThumbnails(path, meta())).resolves.toBe(true);
            expect(statSync(join(metaDir, 'thumbnails_000.jpg')).size).toBeGreaterThan(0);
        });

        it('creates a snapshot for a quoted filename', async () => {
            await expect(ffmpeg.createSnapshot(path, meta())).resolves.toBe(true);
            expect(statSync(snapshot).size).toBeGreaterThan(0);
        });

        it('replaces a snapshot on a successful manual update', async () => {
            mkdirSync(metaDir, { recursive: true });
            writeFileSync(snapshot, 'previous');
            await expect(ffmpeg.updateSnapshot(path, meta(), png)).resolves.toBe(true);
            expect(readFileSync(snapshot).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
            expect(readdirSync(metaDir)).toEqual([SNAPSHOT.FILE]);
        });

        it('publishes a completed MP4 for a quoted filename and cleans up staging files', async () => {
            await expect(ffmpeg.convertToMp4(path)).resolves.toBe(true);
            expect(statSync(converted).size).toBeGreaterThan(0);
            expect(readdirSync(metaDir)).toEqual([CONVERTED_MP4]);
        });

        it.each(['nonzero', 'missing', 'empty'])('rejects %s FFmpeg output and preserves an existing MP4', async (failure) => {
            mkdirSync(metaDir, { recursive: true });
            writeFileSync(converted, 'previous');
            let work: string | undefined;
            jest.spyOn(childProcess, 'execFilePromise').mockImplementationOnce(async (_, args) => {
                const output = args[args.length - 1];
                work = dirname(output);
                if (failure !== 'missing') {
                    writeFileSync(output, failure === 'empty' ? '' : 'incomplete');
                }
                if (failure === 'nonzero') {
                    throw new Error('FFmpeg failed');
                }
            });
            await expect(ffmpeg.convertToMp4(path)).rejects.toBeDefined();
            expect(work).toBeDefined();
            expect(existsSync(work!)).toBe(false);
            expect(readFileSync(converted, 'utf8')).toBe('previous');
            expect(readdirSync(metaDir)).toEqual([CONVERTED_MP4]);
        });

        it.each([CONVERTED_MP4, SNAPSHOT.FILE])('cleans up a partial copy without overwriting %s', async (name) => {
            const info = meta();
            const target = join(metaDir, name);
            mkdirSync(metaDir, { recursive: true });
            writeFileSync(target, 'original');
            jest.spyOn(childProcess, 'execFilePromise').mockImplementationOnce(async (_, args) => {
                writeFileSync(args[args.length - 1], 'output');
            });
            jest.spyOn(files, 'copyFile').mockImplementationOnce(async (_, pending) => {
                writeFileSync(pending, 'partial');
                throw Object.assign(new Error('Copy failed'), { code: 'ENOSPC' });
            });
            const operation = name === CONVERTED_MP4 ? ffmpeg.convertToMp4(path) : ffmpeg.updateSnapshot(path, info, png);
            await expect(operation).rejects.toMatchObject({ code: 'ENOSPC' });
            expect(readFileSync(target, 'utf8')).toBe('original');
            expect(readdirSync(metaDir)).toEqual([name]);
        });

        it('rejects a truncated copy even when the filesystem reported success', async () => {
            jest.spyOn(childProcess, 'execFilePromise').mockImplementationOnce(async (_, args) => {
                writeFileSync(args[args.length - 1], 'complete output');
            });
            jest.spyOn(files, 'copyFile').mockImplementationOnce(async (_, pending) => {
                writeFileSync(pending, 'truncated');
            });
            await expect(ffmpeg.convertToMp4(path)).rejects.toThrow('Incomplete copy');
            expect(readdirSync(metaDir)).toEqual([]);
        });

        it('leaves a manual snapshot intact when the input image cannot be decoded', async () => {
            mkdirSync(metaDir, { recursive: true });
            writeFileSync(snapshot, 'previous');
            await expect(ffmpeg.updateSnapshot(path, meta(), 'data:image/png;base64,YmFk')).rejects.toBeDefined();
            expect(readFileSync(snapshot, 'utf8')).toBe('previous');
            expect(readdirSync(metaDir)).toEqual([SNAPSHOT.FILE]);
        });

        it('checks the video again after copying and discards stale output', async () => {
            jest.spyOn(childProcess, 'execFilePromise').mockImplementationOnce(async (_, args) => {
                writeFileSync(args[args.length - 1], 'output');
            });
            jest.spyOn(files, 'copyFile').mockImplementationOnce(async (source, pending) => {
                copyFileSync(source, pending);
                renameSync(path, join(root, 'moved.wmv'));
                writeFileSync(path, 'reused path');
            });
            await expect(ffmpeg.convertToMp4(path)).rejects.toMatchObject({ code: 'ESTALE' });
            expect(readFileSync(path, 'utf8')).toBe('reused path');
            expect(readdirSync(metaDir)).toEqual([]);
        });

        it('reports a stale source even when FFmpeg itself failed', async () => {
            jest.spyOn(childProcess, 'execFilePromise').mockImplementationOnce(async () => {
                renameSync(path, join(root, 'moved.wmv'));
                writeFileSync(path, 'replacement');
                throw new Error('FFmpeg failed');
            });
            await expect(ffmpeg.convertToMp4(path)).rejects.toMatchObject({ code: 'ESTALE' });
            expect(existsSync(metaDir)).toBe(false);
        });

        it('does not start a conversion if the source is already gone', async () => {
            renameSync(path, join(root, 'moved.wmv'));
            const run = jest.spyOn(childProcess, 'execFilePromise');
            await expect(ffmpeg.convertToMp4(path)).rejects.toMatchObject({ code: 'ESTALE' });
            expect(run).not.toHaveBeenCalled();
            expect(existsSync(metaDir)).toBe(false);
        });

        it('keeps a manual snapshot that was saved during automatic generation', async () => {
            const info = meta();
            jest.spyOn(childProcess, 'execFilePromise').mockImplementationOnce(async (_, args) => {
                mkdirSync(metaDir, { recursive: true });
                writeFileSync(snapshot, 'manual');
                writeFileSync(args[args.length - 1], 'automatic');
            });
            await ffmpeg.createSnapshot(path, info);
            expect(readFileSync(snapshot, 'utf8')).toBe('manual');
        });
    });
});
