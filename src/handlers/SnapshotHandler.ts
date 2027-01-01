import { join } from 'path';
import { AnyRequestHandler, AsyncRequestMethod, RequestMethod, StaticFileResponse } from '../types';
import { validateAndGetVideo } from '../utils/ServerRequestUtils';
import { BAD_REQUEST, FORBIDDEN, CONFLICT, INTERNAL_SERVER_ERROR, isErrorResponse } from '../utils/ServerResponseUtils';
import { useSnapshotManager } from '../videos/SnapshotManager';

const NO_SNAPSHOT_FILE = join(__dirname, '..', '..', 'images', 'no-snapshot.png');

export const snapshotHandler: AnyRequestHandler & { get: RequestMethod; post: AsyncRequestMethod } = {
    path: '/snapshot',
    get: ({ params }) => {
        const video = validateAndGetVideo(params);
        if (isErrorResponse(video)) {
            return { body: video };
        }
        const snapshotManager = useSnapshotManager();
        const path = video.path as string;
        const snapshotPath = snapshotManager.get(path, !video.readOnly);
        if (!snapshotPath) {
            const response: StaticFileResponse = {
                path: NO_SNAPSHOT_FILE,
            };
            return { body: response };
        }
        const response: StaticFileResponse = {
            path: snapshotPath,
        };
        return { body: response };
    },
    post: async ({ params, body }) => {
        if (!body) {
            return { body: BAD_REQUEST };
        }
        const video = validateAndGetVideo(params);
        if (isErrorResponse(video)) {
            return { body: video };
        }
        if (video.readOnly) return { body: FORBIDDEN };
        const snapshotManager = useSnapshotManager();
        const path = video.path as string;
        const dataURL = (body as { dataURL: string }).dataURL;
        if (typeof dataURL !== 'string' || !dataURL.startsWith('data:image/png;base64,')) {
            return { body: BAD_REQUEST };
        }
        if (snapshotManager.isRunning(path)) return { body: CONFLICT };
        const saved = await snapshotManager.update(path, dataURL);
        return { body: saved || INTERNAL_SERVER_ERROR };
    },
};
