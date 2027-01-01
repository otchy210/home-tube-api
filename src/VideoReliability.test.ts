import fs from 'fs';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import ApiServer from './ApiServer';
import logger from './utils/logger';
import { parsePath } from './utils/PathUtils';
import { sha256 } from './utils/StringUtils';
import FFmpeg from './videos/FFmpeg';
import { useStorageManager } from './videos/StorageManager';
import { writeVideoId } from './videos/VideoIdentity';
import { metadataPath } from './videos/VideoLocation';

const id = '2b7e122d-5106-4e33-9693-5c4345e82243';
const otherId = 'b32242f1-7931-4a18-a8ae-95331a30f9f8';
let original: Buffer;
let existing: Buffer;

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
const properties = (path: string) => join(metadataPath(path, id), 'properties.json');
const snapshot = (path: string) => join(metadataPath(path, id), 'snapshot.jpg');

// Remux each fixture once. Every test still gets independent files and metadata.
beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), 'tagged-videos-'));
    try {
        const tagged = (uuid: string) => {
            const output = join(dir, uuid + '.mp4');
            writeVideoId(fixture, output, uuid);
            return readFileSync(output);
        };
        original = tagged(id);
        existing = tagged(otherId);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}, 30000);

beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'storage-'));
    source = join(root, 'source');
    destination = join(root, 'destination');
    mkdirSync(source);
    mkdirSync(destination);
    path = join(source, 'movie.mp4');
    key = 'v1.' + id;
    writeFileSync(path, original);
    const other = join(destination, 'existing.mp4');
    writeFileSync(other, existing);
    mkdirSync(metadataPath(other, otherId), { recursive: true });
    cpSync(parsePath(fixture).metaDir, metadataPath(path, id), { recursive: true });
    writeFileSync(properties(path), JSON.stringify(edits));
    writeFileSync(snapshot(path), 'selected');
    const appConfig = join(root, 'config.json');
    const storages = [source, destination].map((path) => ({ path, enabled: true }));
    writeFileSync(appConfig, JSON.stringify({ storages, ffmpeg: 'ffmpeg' }));
    server = new ApiServer({ port: 0, host: '127.0.0.1', appConfig });
    await server.start();
    await useStorageManager().ready();
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn(logger, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
    jest.restoreAllMocks();
    server.close();
    rmSync(root, { recursive: true, force: true });
});

it('updates both storage indexes and returns the stable key with all saved edits after rename and move', async () => {
    const name = 'renamed 100%.mp4';
    const renamed = join(source, name);
    const moved = join(destination, name);
    const first = await api().post('/rename').query({ key, name }).expect(200);
    expect(first.body).toMatchObject({ key, name, path: renamed, length: 'moment', lengthTag: 'moment', ...edits });
    const second = await api().post('/move').query({ key: first.body.key, dest: destination }).expect(200);
    expect(second.body).toMatchObject({ key, name, path: moved, length: 'moment', lengthTag: 'moment', ...edits });
    for (const previous of [path, renamed]) {
        expect(existsSync(previous)).toBe(false);
        await api()
            .get('/details')
            .query({ key: keyFor(previous) })
            .expect(404);
    }
    const result = await api().get('/details').query({ key: second.body.key }).expect(200);
    expect(result.body).toMatchObject({ path: moved, name, length: expect.any(Number), lengthTag: 'moment', ...edits });
    await api().get('/search?names=source').expect(200, []);
    const matches = (await api().get('/search?tags=trip').expect(200)).body;
    expect(matches).toEqual([{ id: expect.any(Number), values: second.body }]);
    await api().get('/allTags').expect(200, { trip: 1 });
    expect((await api().get('/snapshot').query({ key: second.body.key })).body).toEqual(Buffer.from('selected'));
    expect(readFileSync(moved).equals(original)).toBe(true);
    expect(useStorageManager().getStatus()).toEqual({
        [source]: { status: 'waiting', size: 0 },
        [destination]: { status: 'waiting', size: 2 },
    });
});

it('only publishes saved properties to search, details and tag counts, including after a rescan', async () => {
    const update = { stars: 2, tags: ['edit', 'edit', '__proto__'] };
    const save = (body: object) => api().post('/properties').query({ key }).send(body);
    await save(update).expect(200, update);
    const verify = async () => {
        const result = await api()
            .get('/search')
            .query({ tags: JSON.stringify(['edit']), stars: 2 })
            .expect(200);
        expect(result.body).toEqual([{ id: expect.any(Number), values: expect.objectContaining({ key, ...update }) }]);
        expect((await api().get('/details').query({ key }).expect(200)).body).toMatchObject(update);
        await api()
            .get('/allTags')
            .expect('Cache-Control', 'no-store')
            .expect(200, { edit: 1, ['__proto__']: 1 });
    };
    await verify();
    jest.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
        throw new Error('disk full');
    });
    await save(edits).expect(500);
    await verify();
    await server.rescan();
    await verify();

    const cleared = { stars: null, tags: null };
    await save(cleared).expect(200, cleared);
    expect((await api().get('/details').query({ key }).expect(200)).body).toMatchObject(cleared);
    await api().get('/search?stars=2').expect(200, []);
    await api().get('/allTags').expect(200, {});
});

it('rejects collisions and unindexable names without changing either video or its edits', async () => {
    const other = join(destination, 'movie.mp4');
    writeFileSync(other, 'other video');
    mkdirSync(metadataPath(other, id), { recursive: true });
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
    expect(readFileSync(path).equals(original)).toBe(true);
    expect(JSON.parse(readFileSync(properties(path), 'utf8'))).toEqual(edits);
    expect(readFileSync(snapshot(path), 'utf8')).toBe('selected');
});

it('does not expose MP4 conversion or allow conversion state in edits', async () => {
    await api().post('/convert').query({ key, type: 'mp4' }).expect(404);
    await api().delete('/convert').query({ key, type: 'mp4' }).expect(404);
    expect((await api().get('/serverStatus')).body).not.toHaveProperty('mp4');
    await api().post('/properties').query({ key }).send({ mp4: 'available' }).expect(400);
});

it('keeps a stable key after rescan and restart and rejects duplicate key parameters', async () => {
    await api()
        .get('/details?key=' + key + '&%6bey=' + key)
        .expect(400);
    await api()
        .get('/details?key=' + encodeURIComponent(JSON.stringify(key)))
        .expect(404);
    await server.rescan();
    await api().get('/details').query({ key }).expect(200);
    server.close();
    server = new ApiServer({ port: 0, host: '127.0.0.1', appConfig: join(root, 'config.json') });
    await server.start();
    await server.rescan();
    expect((await api().get('/details').query({ key })).body).toMatchObject({ path, key, readOnly: false, ...edits });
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
    await api().post('/properties').query({ key }).send({ stars: 1 }).expect(404);
    expect(JSON.parse(readFileSync(properties(path), 'utf8'))).toEqual(edits);
});

it('rechecks the destination for unregistered videos before moving', async () => {
    writeFileSync(join(destination, 'unregistered.mp4'), 'unregistered');
    await api().post('/move').query({ key, dest: destination }).expect(403);
    expect(readFileSync(path).equals(original)).toBe(true);
    await api().get('/details').query({ key }).expect(200);
});

it('refreshes the identity after rollback so the same key can be retried', async () => {
    const unlink = fs.unlinkSync;
    const failure = jest.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
        if (target === path) throw new Error('interrupted move');
        unlink(target);
    });
    await api().post('/move').query({ key, dest: destination }).expect(500);
    failure.mockRestore();
    expect(existsSync(join(destination, 'movie.mp4'))).toBe(false);
    expect((await api().get('/details').query({ key }).expect(200)).body).toMatchObject({ path, ...edits });
    await api().post('/move').query({ key, dest: destination }).expect(200);
});
