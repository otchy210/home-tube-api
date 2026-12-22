import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import ApiServer from './ApiServer';
import { CONVERTED_MP4 } from './const';
import { parsePath } from './utils/PathUtils';
import { sha256 } from './utils/StringUtils';
import { useVideoCollection } from './videos/VideoCollection';

describe('ApiServer', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'home-tube-api-'));
    const video = join(tmp, 'test movie 100%.mp4');
    const key = sha256(video.normalize());
    const { metaDir } = parsePath(video);

    let apiServer: ApiServer;
    beforeAll(async () => {
        apiServer = new ApiServer({ port: 0, appConfig: join(tmp, 'config.json') });
        await apiServer.start();
        const source = 'test/storage1/test-movie.mp4';
        cpSync(source, video);
        cpSync(parsePath(source).metaDir, metaDir, { recursive: true });
        useVideoCollection().add(video);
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
        useVideoCollection().add(pending);
        const expected = readFileSync(join(__dirname, '..', 'images', 'no-snapshot.png'));
        const cwd = jest.spyOn(process, 'cwd').mockReturnValue(tmp);
        try {
            const response = await request(apiServer.getHttpServer())
                .get('/snapshot')
                .query({ key: sha256(pending.normalize()) })
                .expect(200)
                .expect('Content-Type', 'image/png');
            expect(response.body).toEqual(expected);
        } finally {
            cwd.mockRestore();
        }
    });
    it('/video serves byte ranges from the original and converted videos', async () => {
        const getRange = () => request(apiServer.getHttpServer()).get('/video').query({ key }).set('Range', 'bytes=0-63').expect(206);
        expect((await getRange()).body).toEqual(readFileSync(video).subarray(0, 64));
        const converted = Buffer.alloc(128, 7);
        writeFileSync(join(metaDir, CONVERTED_MP4), converted);
        expect((await getRange()).body).toEqual(converted.subarray(0, 64));
    });
    afterAll(() => {
        apiServer.close();
        rmSync(tmp, { recursive: true });
    });
});
