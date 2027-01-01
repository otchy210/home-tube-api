import { lstatSync, readFileSync } from 'fs';
import { join } from 'path';
import { VideoProperties } from '../types';
import { writeJson } from '../utils/atomicWrite';
import { useVideoCollection } from './VideoCollection';
import { assertWritable, currentMetaDir } from './VideoLocation';

const readSaved = (file: string): Record<string, unknown> => {
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return {};
    if (!entry.isFile()) throw new Error('Expected regular properties file');
    const values = JSON.parse(readFileSync(file, 'utf8'));
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('Invalid properties');
    const { stars, tags } = values;
    if (stars != null && (!Number.isInteger(stars) || stars < 1 || stars > 5)) throw new Error('Invalid stars');
    if (tags != null && (!Array.isArray(tags) || !tags.every((v: unknown) => typeof v === 'string'))) throw new Error('Invalid tags');
    return values;
};

class PropertiesManager {
    public get(path: string): VideoProperties {
        const { stars, tags } = readSaved(join(currentMetaDir(path), 'properties.json')) as VideoProperties;
        return { ...(stars === undefined ? {} : { stars }), ...(tags === undefined ? {} : { tags }) };
    }

    public update(path: string, properties: VideoProperties): VideoProperties {
        assertWritable(path);
        const file = join(currentMetaDir(path), 'properties.json');
        const saved = readSaved(file);
        delete saved.mp4;
        writeJson(file, { ...saved, ...properties });
        useVideoCollection().updateProperties({ path }, properties);
        return properties;
    }
}

const instance = new PropertiesManager();
export const usePropertiesManager = () => instance;
