import { lstatSync, readFileSync } from 'fs';
import { basename, join } from 'path';
import { isDeepStrictEqual } from 'util';
import { AnalyzedVideo, isRequiredVideoMeta, VideoMeta } from '../types';
import { writeJson } from '../utils/atomicWrite';
import { assertWritable, currentMetaDir, locations, VideoLocation } from './VideoLocation';

const metaFields = ['name', 'duration', 'length', 'vcodec', 'width', 'height', 'acodec', 'fileSize', 'mtime'] as const;

// Do not let saved metadata set key, path, readOnly, or conversion status.
const readMeta = (dir: string): VideoMeta => {
    const file = join(dir, 'meta.json');
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return {};
    if (!entry.isFile()) throw new Error('Expected regular meta.json');
    try {
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        return Object.fromEntries(
            metaFields.flatMap((field) => {
                const value = raw?.[field];
                const text = ['name', 'duration', 'vcodec', 'acodec'].includes(field);
                return (text ? typeof value === 'string' : Number.isFinite(value)) ? [[field, value]] : [];
            })
        );
    } catch (error) {
        if (error instanceof SyntaxError) return {};
        throw error;
    }
};

class MetaManager {
    public get(path: string): VideoMeta {
        const video = locations.get(path);
        const meta = video?.meta ?? readMeta(currentMetaDir(path));
        if (video && !video.id && meta.name && meta.name.normalize() !== basename(path).normalize()) throw new Error('Legacy filename mismatch');
        return { ...meta, name: basename(path) };
    }

    public getRequiredMeta(path: string): AnalyzedVideo | undefined {
        const meta = this.get(path);
        if (isRequiredVideoMeta(meta)) return meta;
    }

    public refresh(video: VideoLocation, replaced: boolean, invalidate: () => void): void {
        const { path, metaDir, meta } = video;
        if (video.readOnly || !meta) return;
        const saved = readMeta(metaDir);
        if (replaced || !isDeepStrictEqual({ ...saved, name: meta.name }, meta)) invalidate();
        if (isDeepStrictEqual(saved, meta)) return;
        assertWritable(path);
        writeJson(join(metaDir, 'meta.json'), meta);
    }

    public rename(path: string, metaDir = currentMetaDir(path)): void {
        const meta = readMeta(metaDir);
        const name = basename(path);
        if (meta.name && meta.name !== name) writeJson(join(metaDir, 'meta.json'), { ...meta, name });
    }
}

const instance = new MetaManager();
export const useMetaManager = () => instance;
