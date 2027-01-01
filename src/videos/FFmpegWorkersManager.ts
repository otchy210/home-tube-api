import { initialize as initializeSnapshotManager, useSnapshotManager } from './SnapshotManager';
import { initialize as initializeThumbnailsManager, useThumbnailsManager } from './ThumbnailsManager';

export const initializeWorkers = (ffmpeg?: string): void => {
    initializeThumbnailsManager(ffmpeg);
    initializeSnapshotManager(ffmpeg);
};

const workers = () => [useThumbnailsManager(), useSnapshotManager()];

export const reinstantiateWorkers = (ffmpeg?: string): void => {
    workers().forEach((worker) => worker.setFFmpeg(ffmpeg));
};

export const stopWorkers = (): void => {
    workers().forEach((worker) => worker.stopMonitoring());
};

export const isVideoBusy = (path: string): boolean => workers().some((worker) => worker.isRunning(path));

export const discardPendingPreviews = (path?: string): void => {
    workers().forEach((worker) => (path === undefined ? worker.clearPending() : worker.discardPending(path)));
};
