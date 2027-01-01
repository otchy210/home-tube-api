import { Values } from '@otchy/sim-doc-db/dist/types';
import { ErrorResponse, RequestParams } from '../types';
import logger from '../utils/logger';
import { BAD_REQUEST, NOT_FOUND } from '../utils/ServerResponseUtils';
import { useVideoCollection } from '../videos/VideoCollection';

export const validateAndGetVideo = (params: RequestParams | undefined): Values | ErrorResponse => {
    if (!params) {
        return BAD_REQUEST;
    }
    const { key } = params;
    if (typeof key !== 'string') {
        return BAD_REQUEST;
    }
    const videoCollection = useVideoCollection();
    let video;
    try {
        video = videoCollection.get(key);
    } catch {
        logger.info(`Video not found: ${key}`);
        return NOT_FOUND;
    }
    return video.values;
};
