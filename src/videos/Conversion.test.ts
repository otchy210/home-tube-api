import fs, { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CONVERTED_MP4 } from '../const';
import { detailsHandler } from '../handlers/DetailsHandler';
import { videoHandler } from '../handlers/VideoHandler';
import { RequestContext, RequestParams } from '../types';
import * as fsPromises from '../utils/fsPromises';
import logger from '../utils/logger';
import { parsePath } from '../utils/PathUtils';
import { sha256 } from '../utils/StringUtils';
import FFmpeg from './FFmpeg';
import { initializeWorkers, isVideoBusy, reinstantiateWorkers, stopWorkers } from './FFmpegWorkersManager';
import { useMetaManager } from './MetaManager';
import { useMp4Manager } from './Mp4Manager';
import { usePropertiesManager } from './PropertiesManager';
import { useVideoCollection } from './VideoCollection';

const properties = usePropertiesManager();
const edits = { stars: 4 as const, tags: ['keep'] };
let root: string;
let path: string;
let output: string;
let context: RequestContext;

beforeEach(() => {
    initializeWorkers('ffmpeg');
    jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    root = mkdtempSync(join(tmpdir(), 'convert-'));
    path = join(root, 'source.mp4');
    cpSync('test/storage1/test-movie.mp4', path);
    const { metaDir } = parsePath(path);
    output = join(metaDir, CONVERTED_MP4);
    useVideoCollection().add(path);
    context = { params: { key: sha256(path.normalize()) } as RequestParams } as RequestContext;
    properties.update(path, edits);
});

afterEach(() => {
    jest.restoreAllMocks();
    stopWorkers();
    useVideoCollection().remove(path);
    rmSync(root, { recursive: true, force: true });
});

it.each(['processing', 'queued'] as const)('resumes %s once after restart, with no meta.json and an old partial copy', async (mp4) => {
    properties.update(path, { ...edits, mp4 });
    writeFileSync(output, 'partial');
    stopWorkers();
    initializeWorkers('ffmpeg');
    const worker = useMp4Manager();
    const index = useMetaManager();
    const convert = jest.spyOn(FFmpeg.prototype, 'convertToMp4').mockImplementation(async () => {
        expect(worker.enqueue({ path })).toBe('processing');
        await index.get(path);
        reinstantiateWorkers('other-ffmpeg');
        expect(useMp4Manager()).toBe(worker);
        expect(isVideoBusy(path)).toBe(true);
        expect(properties.get(path).mp4).toBe('processing');
        expect(videoHandler.get(context).body).toEqual({ path });
        properties.update(path, { ...properties.get(path), tags: ['edited'] });
        writeFileSync(output, 'complete');
        return true;
    });
    expect(videoHandler.get(context).body).toEqual({ path });
    await index.get(path);
    await index.get(path);
    expect(worker.enqueue({ path })).toBe('queued');
    expect(worker.getStatus()).toEqual({ count: 1, current: null });
    expect(isVideoBusy(path)).toBe(true);
    await worker['check']();
    expect(convert).toHaveBeenCalledTimes(1);
    expect(properties.get(path)).toEqual({ ...edits, tags: ['edited'], mp4: 'available' });
    expect(worker.enqueue({ path })).toBe('available');
    expect(worker.getStatus()).toEqual({ count: 0, current: null });
    expect(videoHandler.get(context).body).toEqual({ path: output });
});

it.each(['ffmpeg', 'mkdir', 'no output', 'empty output', 'false', 'status write'])(
    'keeps the original playable and allows retry after %s failure',
    async (stage) => {
        const worker = useMp4Manager();
        const convert = jest.spyOn(FFmpeg.prototype, 'convertToMp4').mockImplementation(async () => {
            if (stage === 'ffmpeg') throw new Error('exit 1');
            if (stage === 'empty output') writeFileSync(output, '');
            if (stage === 'status write') {
                writeFileSync(output, 'complete');
                jest.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
                    throw new Error('disk full');
                });
            }
            return stage !== 'false';
        });
        worker.enqueue({ path });
        if (stage === 'mkdir') jest.spyOn(fsPromises, 'mkdir').mockRejectedValueOnce(new Error('mkdir failed'));
        await worker['check']();
        expect(logger.error).toHaveBeenCalledWith('Video processing failed', path, expect.any(Error));
        expect(properties.get(path)).toEqual({ ...edits, mp4: 'unavailable' });
        expect(videoHandler.get(context).body).toEqual({ path });
        expect(worker.getStatus()).toEqual({ count: 0, current: null });
        convert.mockImplementation(async () => {
            writeFileSync(output, 'retry');
            return true;
        });
        expect(worker.enqueue({ path })).toBe('queued');
        await worker['check']();
        expect(properties.get(path)).toEqual({ ...edits, mp4: 'available' });
        expect(readFileSync(output, 'utf8')).toBe('retry');
    }
);

it('does not strand a job in the client when failure status cannot be written', async () => {
    const worker = useMp4Manager();
    worker.enqueue({ path });
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
        throw new Error('read only');
    });
    await worker['check']();
    expect(detailsHandler.get(context).body).toMatchObject({ ...edits, mp4: 'unavailable' });
    expect(videoHandler.get(context).body).toEqual({ path });
    expect(worker.getStatus()).toEqual({ count: 0, current: null });
});

it.each(['missing', 'empty'])('can replace a stale available status with %s output', (stage) => {
    properties.update(path, { ...edits, mp4: 'available' });
    if (stage === 'empty') writeFileSync(output, '');
    expect(videoHandler.get(context).body).toEqual({ path });
    expect(detailsHandler.get(context).body).toMatchObject({ ...edits, mp4: 'unavailable' });
    expect(useMp4Manager().enqueue({ path })).toBe('queued');
});

it('discards queued work if the source was replaced without modifying the new video properties', async () => {
    const worker = useMp4Manager();
    const convert = jest.spyOn(FFmpeg.prototype, 'convertToMp4');
    worker.enqueue({ path });
    renameSync(path, join(root, 'old.mp4'));
    writeFileSync(path, 'replacement');
    properties.update(path, { tags: ['new'] });
    await worker['check']();
    expect(convert).not.toHaveBeenCalled();
    expect(properties.get(path)).toEqual({ tags: ['new'] });
    expect(worker.getStatus()).toEqual({ count: 0, current: null });
});

it('ignores a stopped worker that finishes copying after a same-process restart', async () => {
    const oldWorker = useMp4Manager();
    oldWorker.enqueue({ path });
    jest.spyOn(fsPromises, 'copyFile').mockImplementationOnce(async (source, file) => {
        fs.copyFileSync(source, file);
        stopWorkers();
        initializeWorkers('ffmpeg');
        await useMetaManager().get(path);
    });
    await oldWorker['check']();
    expect(fs.existsSync(output)).toBe(false);
    expect(useMp4Manager()).not.toBe(oldWorker);
    expect(useMp4Manager().getStatus()).toEqual({ count: 1, current: null });
    expect(properties.get(path)).toEqual({ ...edits, mp4: 'queued' });
});

it('rebuilds broken generated metadata but never overwrites unreadable edits', async () => {
    const index = useMetaManager();
    const { metaDir } = parsePath(path);
    const file = join(metaDir, 'properties.json');
    writeFileSync(join(metaDir, 'meta.json'), '{');
    writeFileSync(file, '{');
    await index.get(path);
    expect(index.getRequiredMeta(path)).toBeUndefined();
    expect(index.isQueued(path)).toBe(true);
    expect(() => useMp4Manager().enqueue({ path })).toThrow();
    expect(readFileSync(file, 'utf8')).toBe('{');
});
