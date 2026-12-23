import fs, { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import logger from '../utils/logger';
import { parsePath } from '../utils/PathUtils';
import { initializeWorkers, stopWorkers } from './FFmpegWorkersManager';
import { useMetaManager } from './MetaManager';
import { usePropertiesManager } from './PropertiesManager';
import { useStorageManager } from './StorageManager';
import { useVideoCollection } from './VideoCollection';

const storage = useStorageManager();
const fixture = 'test/storage1/test-movie.mp4';
const properties = { stars: 4 as const, tags: ['trip'] };
let root: string;
let from: string;
let to: string;
let oldMeta: string;
let newMeta: string;

beforeAll(() => initializeWorkers());
afterAll(() => stopWorkers());

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'move-'));
    from = join(root, 'original.mp4');
    to = join(root, 'renamed.mp4');
    oldMeta = parsePath(from).metaDir;
    newMeta = parsePath(to).metaDir;
    cpSync(fixture, from);
    cpSync(parsePath(fixture).metaDir, oldMeta, { recursive: true });
    useMetaManager().rename(from);
    usePropertiesManager().update(from, properties);
    writeFileSync(join(oldMeta, 'snapshot.jpg'), 'chosen');
    writeFileSync(join(oldMeta, '.note'), 'keep');
});

afterEach(() => {
    jest.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
});

function expectProtected(path: string) {
    const { metaDir, name } = parsePath(path);
    expect(readFileSync(path).equals(readFileSync(fixture))).toBe(true);
    expect(usePropertiesManager().get(path)).toEqual(properties);
    expect(readFileSync(join(metaDir, 'snapshot.jpg'), 'utf8')).toBe('chosen');
    expect(readFileSync(join(metaDir, '.note'), 'utf8')).toBe('keep');
    expect(useMetaManager().getRequiredMeta(path)?.name).toBe(name);
}

it('keeps the entire metadata directory including user files on success', () => {
    storage.renameFileAndMetaDir(from, to);
    expectProtected(to);
    expect(existsSync(from)).toBe(false);
    expect(existsSync(oldMeta)).toBe(false);
});

it('does not merge into an orphaned destination, even if no destination video exists', () => {
    mkdirSync(newMeta, { recursive: true });
    writeFileSync(join(newMeta, 'snapshot.jpg'), 'other');
    expect(() => storage.renameFileAndMetaDir(from, to)).toThrow(expect.objectContaining({ code: 'EEXIST' }));
    expectProtected(from);
    expect(existsSync(to)).toBe(false);
    expect(fs.readdirSync(newMeta)).toEqual(['snapshot.jpg']);
    expect(readFileSync(join(newMeta, 'snapshot.jpg'), 'utf8')).toBe('other');
});

it('never overwrites a destination created during the move', () => {
    const link = fs.linkSync;
    jest.spyOn(fs, 'linkSync').mockImplementationOnce((src, dest) => {
        writeFileSync(dest, 'other video');
        link(src, dest);
    });
    expect(() => storage.renameFileAndMetaDir(from, to)).toThrow(expect.objectContaining({ code: 'EEXIST' }));
    expectProtected(from);
    expect(readFileSync(to, 'utf8')).toBe('other video');
    expect(existsSync(newMeta)).toBe(false);
});

it.each(['EXDEV', 'EACCES'])('leaves the source intact when creating the destination fails with %s', (code) => {
    jest.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
        throw Object.assign(new Error(code), { code });
    });
    expect(() => storage.renameFileAndMetaDir(from, to)).toThrow(expect.objectContaining({ code }));
    expectProtected(from);
    expect(existsSync(to)).toBe(false);
    expect(existsSync(newMeta)).toBe(false);
});

it.each(['directory', 'write', 'unlink'])('rolls back a failure at %s', (stage) => {
    const fail = () => {
        throw new Error('injected failure');
    };
    if (stage === 'directory') jest.spyOn(fs, 'renameSync').mockImplementationOnce(fail);
    if (stage === 'write') jest.spyOn(fs, 'writeFileSync').mockImplementationOnce(fail);
    if (stage === 'unlink') jest.spyOn(fs, 'unlinkSync').mockImplementationOnce(fail);
    expect(() => storage.renameFileAndMetaDir(from, to)).toThrow('injected failure');
    expectProtected(from);
    expect(existsSync(to)).toBe(false);
    expect(existsSync(newMeta)).toBe(false);
});

it('does not truncate saved edits if a properties write fails partway through', () => {
    const write = fs.writeFileSync;
    jest.spyOn(fs, 'writeFileSync').mockImplementationOnce((file) => {
        write(file, '{');
        throw new Error('disk full');
    });
    expect(() => usePropertiesManager().update(from, { stars: 1 })).toThrow('disk full');
    expectProtected(from);
});

it('retains both links and the complete metadata if a second error prevents rollback', () => {
    jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    const rename = fs.renameSync;
    jest.spyOn(fs, 'renameSync').mockImplementation((src, dest) => {
        if (src === newMeta) throw new Error('rollback failed');
        rename(src, dest);
    });
    jest.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
        throw new Error('unlink failed');
    });
    expect(() => storage.renameFileAndMetaDir(from, to)).toThrow(AggregateError);
    expectProtected(to);
    expect(fs.statSync(from).ino).toBe(fs.statSync(to).ino);
    expect(existsSync(oldMeta)).toBe(false);
});

it('does not replace a normalized destination that is still indexed', async () => {
    const collection = useVideoCollection();
    const indexed = join(root, 'café.mp4');
    collection.add(indexed);
    try {
        await expect(storage.rename(from, indexed.normalize('NFD'))).rejects.toMatchObject({ code: 'EEXIST' });
        expectProtected(from);
    } finally {
        collection.remove(indexed);
    }
});
