import { AppConfig, RequestHandler, RequestMethod } from '../types';
import { validateAppConfig } from '../utils/AppConfigUtils';
import { BAD_REQUEST } from '../utils/ServerResponseUtils';

const isConfigUpdate = (value: unknown): value is Partial<AppConfig> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const fields = Object.keys(value);
    if (!fields.length || fields.some((field) => field !== 'storages' && field !== 'ffmpeg')) return false;
    const { storages, ffmpeg } = value as Partial<AppConfig>;
    if (ffmpeg !== undefined && typeof ffmpeg !== 'string') return false;
    if (storages === undefined) return true;
    return Array.isArray(storages) && storages.every((storage) => typeof storage?.path === 'string' && typeof storage.enabled === 'boolean');
};

export const appConfigHandler: RequestHandler & { get: RequestMethod; post: RequestMethod } = {
    path: '/appConfig',
    get: ({ appConfig }) => {
        return { body: appConfig };
    },
    post: ({ apiServer, appConfig, body }) => {
        if (!isConfigUpdate(body)) {
            return { body: BAD_REQUEST };
        }
        const updatedAppConfig = { ...appConfig, ...body };

        const errors = validateAppConfig(updatedAppConfig);
        if (errors.length > 0) {
            return { status: 400, body: errors };
        }
        return { body: apiServer.saveAppConfig(updatedAppConfig) };
    },
};
