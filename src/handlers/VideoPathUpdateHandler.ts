import { AnyRequestHandler, RequestContext, RequestHandlerResponse, RequestParams } from '../types';
import logger from '../utils/logger';
import { validateAndGetVideo } from '../utils/ServerRequestUtils';
import { BAD_REQUEST, FORBIDDEN, CONFLICT, INTERNAL_SERVER_ERROR, isErrorResponse, videoValues } from '../utils/ServerResponseUtils';
import { useStorageManager } from '../videos/StorageManager';
import { useVideoCollection } from '../videos/VideoCollection';

type StorageOperation = 'move' | 'rename';

type VideoPathUpdateOptions = {
    operation: StorageOperation;
    buildDestPath: (srcPath: string, params: RequestParams) => string | undefined;
};

export const handleVideoPathUpdate = async ({ params }: RequestContext, options: VideoPathUpdateOptions): Promise<RequestHandlerResponse> => {
    const video = validateAndGetVideo(params);
    if (isErrorResponse(video)) {
        return { body: video };
    }
    if (video.readOnly) return { body: FORBIDDEN };
    if (!params) {
        return { body: BAD_REQUEST };
    }

    const storageManager = useStorageManager();
    const videoCollection = useVideoCollection();
    const srcPath = video.path as string;
    const destPath = options.buildDestPath(srcPath, params);
    if (!destPath) {
        return { body: BAD_REQUEST };
    }

    try {
        await storageManager[options.operation](srcPath, destPath);
    } catch (error) {
        const storageError = error as Error & { code?: string };
        if (storageError.code === 'EROFS') return { body: FORBIDDEN };
        if (storageError.code === 'EEXIST' || storageError.code === 'EBUSY') {
            logger.warn(`skip ${options.operation}: ${storageError.message}`);
            return { body: CONFLICT };
        }
        throw error;
    }

    const results = Array.from(videoCollection.find({ path: destPath }));
    if (results.length !== 1 || results[0].values.key !== video.key) {
        return { body: INTERNAL_SERVER_ERROR };
    }
    return { body: videoValues(results[0].values, 'summary') };
};

export type VideoPathUpdateHandler = AnyRequestHandler & {
    post: (context: RequestContext) => Promise<RequestHandlerResponse>;
};
