import { RequestHandler, RequestMethod } from '../types';
import { listFolders } from '../utils/FolderUtils';
import { useStorageManager } from '../videos/StorageManager';

export const foldersHandler: RequestHandler & { get: RequestMethod } = {
    path: '/folders',
    get: ({ appConfig }) => {
        const result = appConfig.storages.filter((s) => s.enabled && useStorageManager().canReceive(s.path)).map((s) => listFolders(s.path));
        return { body: result };
    },
};
