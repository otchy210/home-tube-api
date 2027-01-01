import { execFileSync } from 'child_process';
import {
    chmodSync,
    copyFileSync,
    cpSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import ApiServer from './ApiServer';
import { VideoDocument } from './types';
import * as configStore from './utils/AppConfigUtils';
import logger from './utils/logger';
import { parsePath } from './utils/PathUtils';
import { sha256 } from './utils/StringUtils';
import { useSnapshotManager } from './videos/SnapshotManager';
import { useThumbnailsManager } from './videos/ThumbnailsManager';
import { writeVideoId } from './videos/VideoIdentity';
import { metadataPath } from './videos/VideoLocation';

const fixture = 'test/storage1/test-movie.mp4';
const id = '2b7e122d-5106-4e33-9693-5c4345e82243';
const key = 'v1.' + id;
const root = mkdtempSync(join(tmpdir(), 'library-'));
const seed = join(root, 'seed.mp4');
const appConfig = join(root, 'config.json');
const active = join(root, 'active');
const archive = join(root, 'archive');
const config = { storages: [active, archive].map((path) => ({ path, enabled: true })) };
const current = join(active, 'example.mp4');
const legacy = join(archive, 'trip.mp4');
const oldDir = parsePath(legacy).metaDir;
const dir = metadataPath(current, id);
const api = () => request(server.getHttpServer());
const search = async () => ((await api().get('/search').expect(200)).body as VideoDocument[]).map((d) => d.values);
let server: ApiServer;

const inventory = (path: string): unknown[] =>
    readdirSync(path)
        .sort()
        .map((name) => {
            const file = join(path, name);
            const stat = lstatSync(file, { bigint: true });
            return [name, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.isDirectory() ? inventory(file) : null];
        });

beforeAll(() => {
    writeVideoId(fixture, seed, id);
});
beforeEach(async () => {
    writeFileSync(appConfig, JSON.stringify(config));
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    mkdirSync(dir, { recursive: true });
    mkdirSync(oldDir, { recursive: true });
    copyFileSync(seed, current);
    copyFileSync(fixture, legacy);
    writeFileSync(join(dir, 'properties.json'), JSON.stringify({ stars: 5, tags: ['new'], other: 'preserved' }));
    writeFileSync(join(dir, 'snapshot.jpg'), 'chosen');
    writeFileSync(join(oldDir, 'properties.json'), JSON.stringify({ stars: 4, tags: ['trip'], mp4: 'processing', readOnly: false, key, path: current }));
    writeFileSync(join(oldDir, 'converted.mp4'), 'stale');
    server = new ApiServer({ host: '127.0.0.1', port: 0, appConfig });
    await server.start();
    // The first request must wait for the complete initial scan.
    await api().get('/details').query({ key }).expect(200);
});
afterEach(() => {
    server.close();
    jest.restoreAllMocks();
    for (const path of [active, archive]) rmSync(path, { recursive: true, force: true });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

it('allows browsing legacy videos on a writable disk without any implicit writes or jobs', async () => {
    const before = inventory(archive);
    const values = await search();
    const old = values.find((v) => v.path === legacy)!;
    expect(old).toMatchObject({ key: expect.stringMatching(/^legacy[.]/), tags: ['trip'], stars: 4, readOnly: true });
    expect(values.find((v) => v.path === current)).toMatchObject({ key, readOnly: false, tags: ['new'] });
    const query = { key: old.key };
    const details = (await api().get('/details').query(query).expect(200)).body;
    expect(details).toMatchObject({ ...query, path: legacy, readOnly: true, stars: 4 });
    expect(details).not.toHaveProperty('mp4');
    expect((await api().get('/video').query(query).set('Range', 'bytes=0-63').expect(206)).body).toEqual(readFileSync(legacy).subarray(0, 64));
    await api().get('/snapshot').query(query).expect(200).expect('Content-Type', 'image/png');
    await api()
        .get('/thumbnails')
        .query({ ...query, minute: 0 })
        .expect(404);
    await api().post('/properties').query(query).send({ stars: 1 }).expect(403);
    await api().post('/snapshot').query(query).send({ dataURL: 'data:image/png;base64,AA==' }).expect(403);
    await api()
        .post('/rename')
        .query({ ...query, name: 'new.mp4' })
        .expect(403);
    await api()
        .post('/move')
        .query({ ...query, dest: active })
        .expect(403);
    await api().post('/move').query({ key, dest: archive }).expect(403);
    expect((await api().get('/folders')).body).toEqual([{ path: active, name: 'active', folders: [] }]);
    await server.rescan();
    expect(useSnapshotManager().isQueued(legacy)).toBe(false);
    expect(useThumbnailsManager().isQueued(legacy)).toBe(false);
    expect(inventory(archive)).toEqual(before);
    await api()
        .post('/properties')
        .query({ key })
        .send({ tags: ['edit'] })
        .expect(200);
    expect(JSON.parse(readFileSync(join(dir, 'properties.json'), 'utf8'))).toEqual({ stars: 5, tags: ['edit'], other: 'preserved' });
});

it('only applies valid configuration updates after saving', async () => {
    const origin = 'http://example.test';
    const errors = [
        { message: "Storage doesn't exist", source: 'missing-folder' },
        { message: "ffmpeg command doesn't exist", source: 'missing-ffmpeg' },
    ];
    await api()
        .post('/appConfig')
        .set('Origin', origin)
        .send({ storages: [{ path: 'missing-folder', enabled: true }], ffmpeg: 'missing-ffmpeg' })
        .expect('Access-Control-Allow-Origin', origin)
        .expect('Content-Type', /application\/json/)
        .expect(400, errors);
    for (const body of [
        null,
        true,
        [],
        {},
        { unknown: 1 },
        { ffmpeg: 1 },
        { storages: {} },
        { storages: [null] },
        { storages: [{ path: 'test', enabled: 'no' }] },
    ]) {
        await api().post('/appConfig').type('json').send(JSON.stringify(body)).expect(400, '');
    }
    await api().get('/appConfig').expect(200, config);
    expect(JSON.parse(readFileSync(appConfig, 'utf8'))).toEqual(config);

    const update = { storages: [{ path: 'offline', enabled: false }] };
    jest.spyOn(configStore, 'saveAppConfig').mockImplementationOnce(() => {
        throw new Error('disk full');
    });
    await api().post('/appConfig').send(update).expect(500, '');
    await api().get('/appConfig').expect(200, config);
    await api().get('/details').query({ key }).expect(200);
    await api().get('/allTags').expect(200, { new: 1, trip: 1 });

    await api().post('/appConfig').send(update).expect(200, update);
    await api().get('/search').expect(200, []);
    await api().get('/details').query({ key }).expect(404);
    await api().get('/allTags').expect(200, {});
    const updated = { ...update, ffmpeg: '' };
    await api().post('/appConfig').send({ ffmpeg: '' }).expect(200, updated);
    expect(JSON.parse(readFileSync(appConfig, 'utf8'))).toEqual(updated);
});

it('keeps a partial legacy length category separate from seconds without writing metadata', async () => {
    const file = join(oldDir, 'meta.json');
    writeFileSync(file, JSON.stringify({ length: 125 }));
    const before = inventory(archive);
    await server.rescan();
    const result = await api().get('/search?length=short').expect(200).expect('Cache-Control', 'no-store');
    expect(result.body).toHaveLength(1);
    const { values } = result.body[0];
    expect(values).toMatchObject({ path: legacy, readOnly: true, length: 'short', lengthTag: 'short' });
    const details = (await api().get('/details').query({ key: values.key }).expect(200)).body;
    expect(details).toMatchObject({ path: legacy, readOnly: true, lengthTag: 'short' });
    expect(details).not.toHaveProperty('length');
    expect(inventory(archive)).toEqual(before);

    const complete = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
    writeFileSync(file, JSON.stringify({ ...complete, name: 'trip.mp4', length: -1 }));
    await server.rescan();
    const old = (await search()).find((v) => v.path === legacy)!;
    expect(old).not.toHaveProperty('lengthTag');
    expect(old).not.toHaveProperty('length');
    expect((await api().get('/details').query({ key: old.key }).expect(200)).body).not.toHaveProperty('length');
});

it('rejects malformed search conditions instead of passing them to an index', async () => {
    for (const query of [
        'names=null',
        'names=[]',
        'names=[1]',
        'tags={}',
        'stars=6',
        'length=120',
        'size=other',
        'unknown=1',
        'constructor=1',
        '__proto__=1',
    ]) {
        await api()
            .get('/search?' + query)
            .expect(400);
    }
    expect((await api().get('/search?page=2').expect(200)).body).toHaveLength(2);
    const result = await api()
        .get('/search')
        .query({ names: 'example', tags: JSON.stringify(['new']), stars: 5 })
        .expect(200);
    expect(result.body).toEqual([{ id: expect.any(Number), values: expect.objectContaining({ key }) }]);
});

it('expires old keys immediately when the path is reused, without linking old edits to a new video', async () => {
    const oldKey = (await search()).find((v) => v.path === legacy)!.key;
    renameSync(legacy, join(archive, 'renamed.mp4'));
    copyFileSync(fixture, legacy);
    await api().get('/details').query({ key: oldKey }).expect(404);
    renameSync(current, join(active, 'moved.mp4'));
    copyFileSync(fixture, current);
    await api().get('/video').query({ key }).expect(404);
    await api().post('/properties').query({ key }).send({ stars: 2 }).expect(404);
    await server.rescan();
    await api().get('/details').query({ key: oldKey }).expect(404);
    await api()
        .get('/details')
        .query({ key: sha256(current.normalize()) })
        .expect(404);
    expect((await api().get('/details').query({ key })).body).toMatchObject({ name: 'moved.mp4', tags: ['new'] });
    expect((await search()).find((v) => v.path === current)?.stars).toBeUndefined();
    expect((await search()).some((v) => v.path === legacy)).toBe(false);
    await server.rescan();
    expect((await search()).some((v) => v.path === legacy)).toBe(false);
});

it('holds duplicate IDs across roots, including a video-only copy, then resolves the remaining pair', async () => {
    const copy = join(archive, 'copy.mp4');
    copyFileSync(current, copy);
    await server.rescan();
    expect((await search()).map((v) => v.path)).toEqual([legacy]);
    await api().get('/video').query({ key }).expect(404);
    cpSync(dir, metadataPath(copy, id), { recursive: true });
    await server.rescan();
    await api().get('/details').query({ key }).expect(404);
    rmSync(copy);
    rmSync(metadataPath(copy, id), { recursive: true });
    await server.rescan();
    expect((await api().get('/details').query({ key })).body).toMatchObject({ path: current, stars: 5 });
    renameSync(current, copy);
    await server.rescan();
    await api().get('/details').query({ key }).expect(404);
    expect(existsSync(metadataPath(copy, id))).toBe(false);
    expect(readFileSync(join(dir, 'snapshot.jpg'), 'utf8')).toBe('chosen');
});

it('does not choose between a local pair and a second UUID directory left by an external move', async () => {
    const orphan = join(archive, '.home-tube', id);
    cpSync(dir, orphan, { recursive: true });
    await server.rescan();
    await api().get('/details').query({ key }).expect(404);
    expect((await search()).map((v) => v.path)).toEqual([legacy]);
    expect(existsSync(join(orphan, 'properties.json'))).toBe(true);
});

it('blocks interrupted migrations and conflicting folders without modifying either side', async () => {
    const pending = join(active, '.home-tube', 'migration.json');
    writeFileSync(pending, '{}');
    const before = inventory(active);
    await api().post('/properties').query({ key }).send({ stars: 1 }).expect(404);
    await server.rescan();
    expect((await search()).map((v) => v.path)).toEqual([legacy]);
    expect(inventory(active)).toEqual(before);
    rmSync(pending);
    mkdirSync(parsePath(current).metaDir);
    await server.rescan();
    await api().get('/details').query({ key }).expect(404);
    expect(logger.warn).toHaveBeenCalled();
});

it('respects read-only storage and does not follow a symlink to managed data', async () => {
    chmodSync(dir, 0o555);
    try {
        await server.rescan();
        expect((await search()).find((v) => v.key === key)).toMatchObject({ readOnly: true });
        await api().post('/properties').query({ key }).send({ stars: 1 }).expect(403);
    } finally {
        chmodSync(dir, 0o755);
    }
    const outside = join(root, 'unrelated');
    renameSync(dir, outside);
    symlinkSync(outside, dir, 'dir');
    await server.rescan();
    await api().get('/details').query({ key }).expect(404);
    expect(readFileSync(join(outside, 'snapshot.jpg'), 'utf8')).toBe('chosen');
});

it('re-probes a same-path replacement, drops stale codec and previews, and preserves the selected snapshot', async () => {
    writeFileSync(join(dir, 'thumbnails_000.jpg'), 'obsolete');
    const output = join(root, 'optimized.mp4');
    execFileSync('ffmpeg', [
        '-v',
        'error',
        '-nostdin',
        '-f',
        'lavfi',
        '-i',
        'color=black:s=320x180:r=12',
        '-t',
        '1',
        '-c:v',
        'libx264',
        '-metadata',
        'home_tube_video_id=' + id,
        '-movflags',
        'use_metadata_tags',
        output,
    ]);
    // Some optimizers preserve the recording's modification time. Even when
    // the old JPEG looks newer, a changed video invalidates its preview.
    const time = lstatSync(current).mtime;
    utimesSync(output, time, time);
    renameSync(output, current);
    await server.rescan();
    const details = (await api().get('/details').query({ key }).expect(200)).body;
    expect(details).toMatchObject({ key, width: 320, height: 180, length: 1, lengthTag: 'moment', stars: 5, tags: ['new'] });
    expect((await search()).find((video) => video.key === key)).toMatchObject({ width: 320, height: 180, size: 'sd', length: 'moment', lengthTag: 'moment' });
    await api().get('/search?size=fhd').expect(200, []);
    await api().get('/allTags').expect(200, { new: 1, trip: 1 });
    expect(details).not.toHaveProperty('acodec');
    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
    expect(meta).toMatchObject({ name: 'example.mp4', width: 320, height: 180, fileSize: lstatSync(current).size });
    expect(meta).not.toHaveProperty('acodec');
    expect(readFileSync(join(dir, 'snapshot.jpg'), 'utf8')).toBe('chosen');
    await api().get('/thumbnails').query({ key, minute: 0 }).expect(404);
    server.close();
    server = new ApiServer({ port: 0, host: '127.0.0.1', appConfig });
    await server.start();
    await api().get('/thumbnails').query({ key, minute: 0 }).expect(404);
    await api().get('/thumbnails').query({ key, minute: 1 }).expect(404);
    await useThumbnailsManager()['check']();
    await api().get('/thumbnails').query({ key, minute: 0 }).expect(200).expect('Cache-Control', 'no-store');
});

it('holds a lost UUID while the corresponding folder is orphaned, including after a restart', async () => {
    copyFileSync(fixture, current);
    await server.rescan();
    expect((await search()).some((v) => v.path === current)).toBe(false);
    server.close();
    server = new ApiServer({ port: 0, host: '127.0.0.1', appConfig });
    await server.start();
    expect((await search()).some((v) => v.path === current)).toBe(false);
    expect(readFileSync(join(dir, 'snapshot.jpg'), 'utf8')).toBe('chosen');
});

it('honors a migration marker above a configured subdirectory', async () => {
    const home = join(root, '.home-tube');
    mkdirSync(home);
    try {
        writeFileSync(join(home, 'migration.json'), '{}');
        await api().get('/details').query({ key }).expect(404);
        await server.rescan();
        expect(await search()).toHaveLength(0);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

it('holds legacy data when the stored name indicates a different recording', async () => {
    writeFileSync(join(oldDir, 'meta.json'), JSON.stringify({ name: 'different.mp4' }));
    const before = inventory(archive);
    await server.rescan();
    expect((await search()).some((v) => v.path === legacy)).toBe(false);
    expect(inventory(archive)).toEqual(before);
});

it('does not touch a linked preview or expose an ambiguous managed file', async () => {
    const outside = join(archive, 'other.jpg');
    const file = join(dir, 'thumbnails_000.jpg');
    writeFileSync(outside, 'user content');
    symlinkSync(outside, file);
    writeFileSync(join(dir, 'meta.json'), '{}');
    const before = inventory(archive);
    await server.rescan();
    await api().get('/details').query({ key }).expect(404);
    expect(inventory(archive)).toEqual(before);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
});

it('rejects a noncanonical UUID directory spelling in another root', async () => {
    const duplicate = join(archive, '.home-tube', id.toUpperCase());
    mkdirSync(duplicate);
    await server.rescan();
    await api().get('/details').query({ key }).expect(404);
    expect(readdirSync(duplicate)).toEqual([]);
});
