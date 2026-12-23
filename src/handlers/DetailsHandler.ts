import { RequestHandler, RequestMethod } from '../types';
import { validateAndGetVideo } from '../utils/ServerRequestUtils';
import { isErrorResponse } from '../utils/ServerResponseUtils';
import { useMetaManager } from '../videos/MetaManager';
import { useMp4Manager } from '../videos/Mp4Manager';
import { usePropertiesManager } from '../videos/PropertiesManager';

export const detailsHandler: RequestHandler & { get: RequestMethod } = {
    path: '/details',
    get: ({ params }) => {
        const video = validateAndGetVideo(params);
        if (isErrorResponse(video)) {
            return { body: video };
        }
        const path = video.path as string;
        const metaManager = useMetaManager();
        const meta = metaManager.getRequiredMeta(path);
        const propertiesManager = usePropertiesManager();
        const properties = propertiesManager.get(path);
        if (properties.mp4 === 'processing' || properties.mp4 === 'queued') {
            // A failed status write must not leave the client waiting for a job that no longer exists.
            const worker = useMp4Manager();
            if (!metaManager.isRunning(path) && !worker.isRunning(path) && !worker.isQueued(path)) properties.mp4 = 'unavailable';
        }
        return { body: { ...video, ...meta, ...properties } };
    },
};
