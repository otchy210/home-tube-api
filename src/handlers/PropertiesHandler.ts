import { RequestHandler, RequestMethod, VideoProperties } from '../types';
import { validateAndGetVideo } from '../utils/ServerRequestUtils';
import { BAD_REQUEST, FORBIDDEN, isErrorResponse } from '../utils/ServerResponseUtils';
import { usePropertiesManager } from '../videos/PropertiesManager';

// Validate before writing. Invalid values can also prevent indexing on the next startup.
const isEdit = (value: unknown): value is VideoProperties => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const keys = Object.keys(value);
    if (!keys.length || keys.some((key) => key !== 'stars' && key !== 'tags')) return false;
    const { stars, tags } = value as VideoProperties;
    if (stars != null && (!Number.isInteger(stars) || stars < 1 || stars > 5)) return false;
    return tags == null || (Array.isArray(tags) && tags.every((tag) => typeof tag === 'string'));
};

export const propertiesHandler: RequestHandler & { post: RequestMethod } = {
    path: '/properties',
    post: ({ params, body }) => {
        const video = validateAndGetVideo(params);
        if (isErrorResponse(video)) {
            return { body: video };
        }
        if (video.readOnly) return { body: FORBIDDEN };
        if (!isEdit(body)) {
            return { body: BAD_REQUEST };
        }
        const path = video.path as string;
        const propertiesManager = usePropertiesManager();
        const currentProperties = propertiesManager.get(path);
        const updatedProperties = { ...currentProperties, ...body };
        return { body: propertiesManager.update(path, updatedProperties) };
    },
};
