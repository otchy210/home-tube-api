import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RequestContext, RequestParams, Json } from '../types';
import * as sru from '../utils/ServerRequestUtils';
import { BAD_REQUEST } from '../utils/ServerResponseUtils';
import { usePropertiesManager } from '../videos/PropertiesManager';
import { propertiesHandler } from './PropertiesHandler';

describe('PropertiesHandler', () => {
    let root: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'properties-handler-'));
        const path = join(root, 'test-movie.mp4');
        writeFileSync(path, '');
        usePropertiesManager().update(path, { stars: 5, tags: ['tag1', 'tag2', 'tag3'] });
        jest.spyOn(sru, 'validateAndGetVideo').mockReturnValue({ path });
    });

    afterEach(() => {
        jest.restoreAllMocks();
        rmSync(root, { recursive: true, force: true });
    });

    describe('post', () => {
        it('returns BAD_REQUEST when no body', () => {
            const mockedContext = {} as RequestContext;
            expect(propertiesHandler.post(mockedContext).body).toBe(BAD_REQUEST);
        });
        it('updates only stars property', () => {
            const mockedContext = {
                body: { stars: 1 } as Json,
            } as RequestContext;
            expect(propertiesHandler.post(mockedContext).body).toStrictEqual({
                stars: 1,
                tags: ['tag1', 'tag2', 'tag3'],
            });
        });
        it('updates both stars and tags properties', () => {
            const mockedContext = {
                params: {} as RequestParams,
                body: { stars: 1, tags: ['tag4', 'tag5'] } as Json,
            } as RequestContext;
            expect(propertiesHandler.post(mockedContext).body).toStrictEqual({
                stars: 1,
                tags: ['tag4', 'tag5'],
            });
        });
    });
});
