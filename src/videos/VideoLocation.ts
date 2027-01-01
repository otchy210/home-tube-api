import { randomUUID } from 'crypto';
import { accessSync, constants, lstatSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { META_DIR } from '../const';
import { VideoMeta } from '../types';
import { parsePath } from '../utils/PathUtils';

// Only the scanner and a successfully completed move publish locations. Never
// infer a writable location from a URL, a filename, or fields in saved JSON.
export type VideoLocation = {
    root: string;
    path: string;
    key: string;
    id?: string;
    stamp: string;
    metaDir: string;
    directoryId?: string;
    readOnly: boolean;
    meta?: VideoMeta;
};

export const locations = new Map<string, VideoLocation>();

const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });

export const sourceStamp = (path: string): string => {
    const s = stat(path);
    if (!s?.isFile() || s.nlink !== 1n) throw new Error('Expected a single regular video file');
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
};

export const directoryId = (path: string) => {
    const dir = stat(path);
    if (!dir) return;
    if (!dir.isDirectory()) throw new Error('Expected a directory without symlinks');
    return [dir.dev, dir.ino].join(':');
};

export const rootAvailable = (root: string): boolean => {
    if (!directoryId(root)) return false;
    // The monitored root may be inside a library undergoing an offline migration.
    let path = resolve(root);
    for (;;) {
        const dir = join(path, META_DIR);
        if (directoryId(dir) && stat(join(dir, 'migration.json'))) return false;
        if (dirname(path) === path) return true;
        path = dirname(path);
    }
};

export const writable = (path: string): boolean => {
    try {
        accessSync(path, constants.W_OK);
        return Boolean(lstatSync(path).mode & 0o222);
    } catch {
        return false;
    }
};

export const metadataPath = (path: string, id?: string) => (id ? join(dirname(path), META_DIR, id) : parsePath(path).metaDir);
export const currentMetaDir = (path: string) => locations.get(path)?.metaDir ?? parsePath(path).metaDir;

export const locate = (root: string, path: string, stamp: string, id?: string, meta?: VideoMeta): VideoLocation => {
    const parent = dirname(path);
    const metaDir = metadataPath(path, id);
    directoryId(join(parent, META_DIR));
    const folder = directoryId(metaDir);
    if (id && (!folder || directoryId(metadataPath(path)))) throw new Error('Missing UUID folder or conflicting legacy folder');
    const previous = locations.get(path);
    const unchanged = previous && previous.stamp === stamp && previous.directoryId === folder && previous.id === id;
    return {
        root,
        path,
        stamp,
        id,
        metaDir,
        directoryId: folder,
        meta,
        key: id ? 'v1.' + id : unchanged ? previous.key : 'legacy.' + randomUUID(),
        readOnly: !id || !writable(path) || !writable(parent) || !writable(metaDir),
    };
};

export const isCurrent = (video: VideoLocation): boolean => {
    try {
        if (!rootAvailable(dirname(video.path)) || video.stamp !== sourceStamp(video.path)) return false;
        directoryId(dirname(video.metaDir));
        return directoryId(video.metaDir) === video.directoryId && (!video.id || !directoryId(metadataPath(video.path)));
    } catch {
        return false;
    }
};

export const canWrite = (path: string): boolean => {
    const video = locations.get(path);
    return !!video?.id && !video.readOnly && isCurrent(video) && writable(video.metaDir) && writable(path) && writable(dirname(path));
};

export const assertWritable = (path: string) => {
    if (!canWrite(path)) throw Object.assign(new Error('Read-only or stale video'), { code: 'EROFS' });
};
