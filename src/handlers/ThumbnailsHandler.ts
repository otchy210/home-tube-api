import { RequestHandler, RequestMethod, RequestParams, StaticFileResponse } from '../types';
import { validateAndGetVideo } from '../utils/ServerRequestUtils';
import { BAD_REQUEST, isErrorResponse, NOT_FOUND } from '../utils/ServerResponseUtils';
import { useThumbnailsManager } from '../videos/ThumbnailsManager';

export const thumbnailsHandler: RequestHandler & { get: RequestMethod } = {
    path: '/thumbnails',
    get: ({ params }) => {
        const video = validateAndGetVideo(params);
        if (isErrorResponse(video)) {
            return { body: video };
        }
        const { minute } = params as RequestParams;
        if (typeof minute !== 'number' || !Number.isSafeInteger(minute) || minute < 0) {
            return { body: BAD_REQUEST };
        }
        const thumbnailsManager = useThumbnailsManager();
        const path = video.path as string;
        const thumbnailsPath = thumbnailsManager.get(path, minute, !video.readOnly);
        if (!thumbnailsPath) {
            return { body: NOT_FOUND };
        }
        const response: StaticFileResponse = {
            path: thumbnailsPath,
        };
        return { body: response };
    },
};
