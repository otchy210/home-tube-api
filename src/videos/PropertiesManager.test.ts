import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { VideoProperties } from '../types';
import { locations, locate, metadataPath, sourceStamp } from '../videos/VideoLocation';
import { usePropertiesManager } from './PropertiesManager';

describe('PropertiesManager', () => {
    const propertiesManager = usePropertiesManager();
    describe('get', () => {
        it('returns empty object if no properties file', () => {
            const properties = propertiesManager.get('test/storage1/test-movie.wmv');
            expect(properties).toEqual({});
        });
        it('reads properties file properly when it exists', () => {
            const properties = propertiesManager.get('test/storage1/test-movie.mp4');
            expect(properties).toStrictEqual({
                stars: 5,
                tags: ['tag1', 'tag2', 'tag3'],
            });
        });
    });
    describe('update', () => {
        it('updates an existing properties file', () => {
            const root = mkdtempSync(join(tmpdir(), 'properties-manager-'));
            try {
                const path = join(root, 'test-movie.mp4');
                writeFileSync(path, '');
                const id = '2b7e122d-5106-4e33-9693-5c4345e82243';
                mkdirSync(metadataPath(path, id), { recursive: true });
                locations.set(path, locate(root, path, sourceStamp(path), id));
                propertiesManager.update(path, { stars: 5, tags: ['original'] });
                const updatedProperties: VideoProperties = { stars: 1, tags: ['tagA', 'tagB', 'tagC'] };
                propertiesManager.update(path, updatedProperties);
                expect(propertiesManager.get(path)).toStrictEqual(updatedProperties);
            } finally {
                locations.clear();
                rmSync(root, { recursive: true, force: true });
            }
        });
    });
});
