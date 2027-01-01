import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import ApiServer from './ApiServer';
import { parsePath } from './utils/PathUtils';
import { useVideoCollection } from './videos/VideoCollection';
import { locations, locate, sourceStamp } from './videos/VideoLocation';

describe('ApiServer', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'home-tube-api-'));
    const video = join(tmp, 'test movie 100%.mp4');
    let key: string;
    const { metaDir } = parsePath(video);

    let apiServer: ApiServer;
    beforeAll(async () => {
        apiServer = new ApiServer({ port: 0, host: '127.0.0.1', appConfig: join(tmp, 'config.json') });
        await apiServer.start();
        const source = 'test/storage1/test-movie.mp4';
        cpSync(source, video);
        cpSync(parsePath(source).metaDir, metaDir, { recursive: true });
        const binding = locate(tmp, video, sourceStamp(video));
        key = binding.key;
        locations.set(video, binding);
        useVideoCollection().add(video, key);
    });
    it('returns 404 for unknown path', async () => {
        await request(apiServer.getHttpServer()).get('/dummy').expect(404);
    });
    it('/appConfig returns default appConfig', async () => {
        await request(apiServer.getHttpServer()).get('/appConfig').expect(200, { storages: [] });
    });
    it.each([
        ['/snapshot', 'snapshot.jpg'],
        ['/thumbnails?minute=0', 'thumbnails_000.jpg'],
    ])('%s serves the image inside .home-tube', async (url, file) => {
        const response = await request(apiServer.getHttpServer()).get(url).query({ key }).expect(200).expect('Content-Type', 'image/jpeg');
        expect(response.body).toEqual(readFileSync(join(metaDir, file)));
    });
    it('/snapshot serves the packaged fallback image from any working directory', async () => {
        const pending = join(tmp, 'pending.mp4');
        cpSync(video, pending);
        const binding = locate(tmp, pending, sourceStamp(pending));
        locations.set(pending, binding);
        useVideoCollection().add(pending, binding.key);
        const expected = readFileSync(join(__dirname, '..', 'images', 'no-snapshot.png'));
        const cwd = jest.spyOn(process, 'cwd').mockReturnValue(tmp);
        try {
            const response = await request(apiServer.getHttpServer())
                .get('/snapshot')
                .query({ key: binding.key })
                .expect(200)
                .expect('Content-Type', 'image/png');
            expect(response.body).toEqual(expected);
        } finally {
            cwd.mockRestore();
        }
    });
    it('/video serves byte ranges from the original even with an old converted copy', async () => {
        const getRange = () => request(apiServer.getHttpServer()).get('/video').query({ key }).set('Range', 'bytes=0-63').expect(206);
        expect((await getRange()).body).toEqual(readFileSync(video).subarray(0, 64));
        const converted = Buffer.alloc(128, 7);
        writeFileSync(join(metaDir, 'converted.mp4'), converted);
        expect((await getRange()).body).toEqual(readFileSync(video).subarray(0, 64));
    });
    afterAll(() => {
        apiServer.close();
        rmSync(tmp, { recursive: true });
    });
});
