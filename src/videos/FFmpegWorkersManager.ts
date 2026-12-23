import { initialize as initializeMetaManager, useMetaManager } from './MetaManager';
import { initialize as initializeMp4Manager, useMp4Manager } from './Mp4Manager';
import { initialize as initializeSnapshotManager, useSnapshotManager } from './SnapshotManager';
import { initialize as initializeThumbnailsManager, useThumbnailsManager } from './ThumbnailsManager';

export const initializeWorkers = (ffmpeg?: string): void => {
    initializeMetaManager(ffmpeg);
    initializeThumbnailsManager(ffmpeg);
    initializeSnapshotManager(ffmpeg);
    initializeMp4Manager(ffmpeg);
};

const workers = () => [useMetaManager(), useThumbnailsManager(), useSnapshotManager(), useMp4Manager()];

export const reinstantiateWorkers = (ffmpeg?: string): void => {
    workers().forEach((worker) => worker.setFFmpeg(ffmpeg));
};

export const stopWorkers = (): void => {
    workers().forEach((worker) => worker.stopMonitoring());
};

export const isVideoBusy = (path: string): boolean => {
    return workers().some((worker) => worker.isRunning(path)) || useMp4Manager().isQueued(path);
};

// Derivative jobs are recreated when the new path is indexed. Never let them run on a reused path.
export const discardPendingPreviews = (path: string): void => {
    useMetaManager().discardPending(path);
    useThumbnailsManager().discardPending(path);
    useSnapshotManager().discardPending(path);
};
