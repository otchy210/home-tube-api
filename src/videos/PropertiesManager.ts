import { lstatSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { CONVERTED_MP4 } from '../const';
import { VideoProperties } from '../types';
import { writeJson } from '../utils/atomicWrite';
import { parsePath } from '../utils/PathUtils';
import { useVideoCollection } from './VideoCollection';

const PROPERTIES_FILE = 'properties.json';

export const getPropertiesPath = (metaDir: string): string => {
    return join(metaDir, PROPERTIES_FILE);
};

export const hasConvertedVideo = (metaDir: string): boolean => {
    const file = lstatSync(join(metaDir, CONVERTED_MP4), { throwIfNoEntry: false });
    return !!file?.isFile() && file.size > 0;
};

export const readProperties = (metaDir: string): VideoProperties => {
    const file = getPropertiesPath(metaDir);
    if (!lstatSync(file, { throwIfNoEntry: false })) return {};
    return JSON.parse(readFileSync(file, 'utf8')) as VideoProperties;
};

class PropertiesManager {
    public get(path: string): VideoProperties {
        const { metaDir } = parsePath(path);
        const properties = readProperties(metaDir);
        if (properties.mp4 === 'available' && !hasConvertedVideo(metaDir)) {
            properties.mp4 = 'unavailable';
        }
        useVideoCollection().updateProperties({ path }, properties);
        return properties;
    }

    public update(path: string, properties: VideoProperties): VideoProperties {
        const { metaDir } = parsePath(path);
        if (!lstatSync(path).isFile()) throw new Error('Expected a regular video file');
        mkdirSync(metaDir, { recursive: true });
        writeJson(getPropertiesPath(metaDir), properties);
        useVideoCollection().updateProperties({ path }, properties);
        return properties;
    }
}

const instance = new PropertiesManager();

export const usePropertiesManager = (): PropertiesManager => {
    return instance;
};
