import { RequestHandler, RequestMethod, ServerStatus } from '../types';
import { useSnapshotManager } from '../videos/SnapshotManager';
import { useStorageManager } from '../videos/StorageManager';
import { useThumbnailsManager } from '../videos/ThumbnailsManager';
import { useVideoCollection } from '../videos/VideoCollection';

export const serverStatusHandler: RequestHandler & { get: RequestMethod } = {
    path: '/serverStatus',
    get: () => {
        const storageManager = useStorageManager();
        const collection = useVideoCollection();
        const thumbnailsManager = useThumbnailsManager();
        const snapshotManager = useSnapshotManager();

        const status: ServerStatus = {
            storages: storageManager.getStatus(),
            indexedVideo: collection.size(),
            meta: storageManager.getScanStatus(),
            thumbnails: thumbnailsManager.getStatus(),
            snapshot: snapshotManager.getStatus(),
        };
        return { body: status };
    },
};
