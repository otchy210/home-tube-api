import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setTimeout as delay } from 'timers/promises';
import request from 'supertest';
import ApiServer from './ApiServer';
import { CONVERTED_MP4 } from './const';
import logger from './utils/logger';
import { parsePath } from './utils/PathUtils';
import { sha256 } from './utils/StringUtils';
import FFmpeg from './videos/FFmpeg';
import { useMp4Manager } from './videos/Mp4Manager';
import { useStorageManager } from './videos/StorageManager';

const keyFor = (path: string) => sha256(path.normalize());
const edits = { stars: 4, tags: ['trip'] };
const fixture = 'test/storage1/test-movie.mp4';
let root: string;
let source: string;
let destination: string;
let path: string;
let key: string;
let server: ApiServer;

const api = () => request(server.getHttpServer());
const properties = (path: string) => join(parsePath(path).metaDir, 'properties.json');
const snapshot = (path: string) => join(parsePath(path).metaDir, 'snapshot.jpg');

beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'storage-'));
    source = join(root, 'source');
    destination = join(root, 'destination');
    mkdirSync(source);
    mkdirSync(destination);
    path = join(source, 'movie.mp4');
    key = keyFor(path);
    cpSync(fixture, path);
    cpSync(parsePath(fixture).metaDir, parsePath(path).metaDir, { recursive: true });
    writeFileSync(properties(path), JSON.stringify(edits));
    writeFileSync(snapshot(path), 'selected');
    const appConfig = join(root, 'config.json');
    const storages = [source, destination].map((path) => ({ path, enabled: true }));
    writeFileSync(appConfig, JSON.stringify({ storages, ffmpeg: 'ffmpeg' }));
    server = new ApiServer({ port: 0, appConfig });
    await server.start();
    const storage = useStorageManager();
    while (Object.values(storage.getStatus()).some(({ status }) => status !== 'waiting')) await delay(5);
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn(logger, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
    jest.restoreAllMocks();
    server.close();
    rmSync(root, { recursive: true, force: true });
});

it('updates both storage indexes and returns the new key with all saved edits after rename and move', async () => {
    const name = 'renamed 100%.mp4';
    const renamed = join(source, name);
    const moved = join(destination, name);
    const first = await api().post('/rename').query({ key, name }).expect(200);
    expect(first.body).toMatchObject({ key: keyFor(renamed), name, ...edits });
    const second = await api().post('/move').query({ key: first.body.key, dest: destination }).expect(200);
    expect(second.body).toMatchObject({ key: keyFor(moved), name, ...edits });
    for (const previous of [path, renamed]) {
        expect(existsSync(previous)).toBe(false);
        await api()
            .get('/details')
            .query({ key: keyFor(previous) })
            .expect(400);
    }
    const result = await api().get('/details').query({ key: second.body.key }).expect(200);
    expect(result.body).toMatchObject({ path: moved, name, ...edits });
    expect((await api().get('/snapshot').query({ key: second.body.key })).body).toEqual(Buffer.from('selected'));
    expect(readFileSync(moved).equals(readFileSync(fixture))).toBe(true);
    expect(useStorageManager().getStatus()).toEqual({
        [source]: { status: 'waiting', size: 0 },
        [destination]: { status: 'waiting', size: 1 },
    });
});

it('rejects collisions and unindexable names without changing either video or its edits', async () => {
    const other = join(destination, 'movie.mp4');
    writeFileSync(other, 'other video');
    mkdirSync(parsePath(other).metaDir, { recursive: true });
    writeFileSync(snapshot(other), 'other image');
    writeFileSync(properties(other), '{"stars":1}');
    await api().post('/move').query({ key, dest: destination }).expect(409);
    await api().post('/rename').query({ key, name: 'movie.mp4' }).expect(409);
    for (const name of ['.hidden.mp4', 'lost.txt', '../moved.mp4']) {
        await api().post('/rename').query({ key, name }).expect(400);
    }
    expect(readFileSync(other, 'utf8')).toBe('other video');
    expect(readFileSync(properties(other), 'utf8')).toBe('{"stars":1}');
    expect(readFileSync(snapshot(other), 'utf8')).toBe('other image');
    expect(readFileSync(path).equals(readFileSync(fixture))).toBe(true);
    expect(JSON.parse(readFileSync(properties(path), 'utf8'))).toEqual(edits);
    expect(readFileSync(snapshot(path), 'utf8')).toBe('selected');
});

it('rejects moves during queued and running conversions and preserves edits made during the job', async () => {
    const convert = () => api().post('/convert').query({ key, type: 'mp4' });
    const move = () => api().post('/move').query({ key, dest: destination });
    await convert().expect(200, { status: 'queued' });
    await move().expect(409);
    jest.spyOn(FFmpeg.prototype, 'convertToMp4').mockImplementation(async () => {
        await api().post('/rename').query({ key, name: 'other.mp4' }).expect(409);
        await move().expect(409);
        await convert().expect(200, { status: 'processing' });
        await api().post('/properties').query({ key }).send({ mp4: 'available' }).expect(400);
        await api().post('/properties').query({ key }).send({ stars: 5 }).expect(200);
        writeFileSync(join(parsePath(path).metaDir, CONVERTED_MP4), 'completed');
        return true;
    });
    await useMp4Manager()['check']();
    const response = await move().expect(200);
    const details = await api().get('/details').query({ key: response.body.key }).expect(200);
    expect(details.body).toMatchObject({ mp4: 'available', stars: 5, tags: edits.tags });
    expect(readFileSync(snapshot(response.body.path), 'utf8')).toBe('selected');
});

it('awaits manual snapshot writes, blocks competing writes and reports failure without losing the original', async () => {
    const save = () => api().post('/snapshot').query({ key }).send({ dataURL: 'data:image/png;base64,AA==' });
    const update = jest.spyOn(FFmpeg.prototype, 'updateSnapshot').mockImplementationOnce(async () => {
        await save().expect(409);
        await api().post('/move').query({ key, dest: destination }).expect(409);
        return false;
    });
    await save().expect(500);
    update.mockRejectedValueOnce(new Error('disk full'));
    await save().expect(500);
    expect(readFileSync(snapshot(path), 'utf8')).toBe('selected');
    update.mockResolvedValueOnce(true);
    await save().expect(200, 'true');
    expect(update).toHaveBeenCalledTimes(3);
});

it('does not overwrite edits on invalid requests or recreate metadata for a missing source', async () => {
    await api().post('/properties?key').send({ stars: 1 }).expect(400);
    await api().post('/properties?key=%').send({ stars: 1 }).expect(400);
    await api().post('/properties').query({ key }).type('json').send('{').expect(400);
    await api().get('/details').query({ key }).expect(200);
    for (const invalid of [{ stars: 9 }, { tags: 'wrong' }, { tags: [false] }, { mp4: 'available' }]) {
        await api().post('/properties').query({ key }).send(invalid).expect(400);
        expect(JSON.parse(readFileSync(properties(path), 'utf8'))).toEqual(edits);
    }
    rmSync(path);
    await api().post('/properties').query({ key }).send({ stars: 1 }).expect(500);
    expect(JSON.parse(readFileSync(properties(path), 'utf8'))).toEqual(edits);
});
