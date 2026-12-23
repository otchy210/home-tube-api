import { basename, dirname, join } from 'path';
import { isVideoName } from '../videos/StorageMonitor';
import { handleVideoPathUpdate, VideoPathUpdateHandler } from './VideoPathUpdateHandler';

export const renameHandler: VideoPathUpdateHandler = {
    path: '/rename',
    post: (context) =>
        handleVideoPathUpdate(context, {
            operation: 'rename',
            buildDestPath: (srcPath, params) => {
                const { name } = params;
                if (typeof name !== 'string' || basename(name) !== name || !isVideoName(name)) return;
                return join(dirname(srcPath), name);
            },
        }),
};
