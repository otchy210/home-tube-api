import { RequestContext } from '../types';
import { listFolders } from '../utils/FolderUtils';
import { useStorageManager } from '../videos/StorageManager';
import { foldersHandler } from './FoldersHandler';

describe('foldersHandler', () => {
    it('returns folders only for enabled, migrated storages', () => {
        const appConfig = {
            storages: [
                { path: 'test/storage2', enabled: true },
                { path: 'test/storage1', enabled: false },
            ],
        };
        const context = { appConfig } as RequestContext;
        expect(foldersHandler.get(context).body).toEqual([]);
        jest.spyOn(useStorageManager(), 'canReceive').mockReturnValue(true);
        const response = foldersHandler.get(context);
        expect(response.body).toStrictEqual([listFolders('test/storage2')]);
    });
});
