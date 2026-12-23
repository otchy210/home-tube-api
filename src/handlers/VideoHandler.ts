import { join } from 'path';
import { CONVERTED_MP4 } from '../const';
import { RequestHandler, RequestMethod, StaticFileResponse } from '../types';
import logger from '../utils/logger';
import { parsePath } from '../utils/PathUtils';
import { validateAndGetVideo } from '../utils/ServerRequestUtils';
import { isErrorResponse } from '../utils/ServerResponseUtils';
import { hasConvertedVideo, readProperties } from '../videos/PropertiesManager';

const canServeConverted = (metaDir: string) => {
    try {
        if (!hasConvertedVideo(metaDir)) return false;
        // Older libraries can have a completed conversion without an MP4 status.
        const { mp4 } = readProperties(metaDir);
        return mp4 === undefined || mp4 === 'available';
    } catch (error) {
        logger.error('Cannot verify converted video', error);
        return false;
    }
};

export const videoHandler: RequestHandler & { get: RequestMethod } = {
    path: '/video',
    get: ({ params }) => {
        const video = validateAndGetVideo(params);
        if (isErrorResponse(video)) {
            return { body: video };
        }
        const videoPath = video.path as string;
        const { metaDir } = parsePath(videoPath);
        const convertedMp4Path = join(metaDir, CONVERTED_MP4);
        const path = canServeConverted(metaDir) ? convertedMp4Path : videoPath;
        const response: StaticFileResponse = {
            path,
        };
        return { body: response };
    },
};
