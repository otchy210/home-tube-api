import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import StorageMonitor, { getExtension, readDir } from './StorageMonitor';

describe('getExtension', () => {
    it('works', () => {
        expect(getExtension('filename.abc')).toBe('abc');
        expect(getExtension('filename.abc.def')).toBe('def');
        expect(getExtension('filename.ABC')).toBe('abc');
    });
});

describe('readDir', () => {
    it('works', () => {
        const result = new Set<string>();
        const root = 'test/storage2';
        return readDir(root, result).then(() => {
            expect(result.size).toBe(2);
            expect(result.has(`${root}/a/b/a/test-movie.mp4`)).toBe(true);
            expect(result.has(`${root}/b/test-movie.avi`)).toBe(true);
            expect(result.has(`${root}/.hidden-movie.mp4`)).toBe(false);
        });
    });
});

describe('StorageMonitor', () => {
    let root: string;
    let original: string;
    let added: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'storage-monitor-'));
        const nested = join(root, 'a', 'b', 'a');
        original = join(nested, 'test-movie.mp4');
        added = join(nested, 'test-movie2.mp4');
        mkdirSync(nested, { recursive: true });
        mkdirSync(join(root, 'b'));
        writeFileSync(original, '');
        writeFileSync(join(root, 'b', 'test-movie.avi'), '');
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it('retrieves initial data', (done) => {
        const listener = jest.fn();
        const worker = new StorageMonitor(root, 1, listener);
        worker.start().then((result) => {
            expect(result.size).toBe(2);
            worker.stop();
            done();
        });
    });

    it('monitors file creation and deletion', (done) => {
        const listener = jest.fn();
        const worker = new StorageMonitor(root, 0.1, listener);
        worker.start().then(() => {
            expect(listener).toHaveBeenCalledTimes(1);
            listener.mockReset();
        });
        setTimeout(() => {
            writeFileSync(added, '');
        }, 100);
        setTimeout(() => {
            expect(listener).toHaveBeenCalledTimes(1);
            expect(listener).toHaveBeenCalledWith(new Set([added]), new Set());
            listener.mockReset();
        }, 300);
        setTimeout(() => {
            rmSync(original);
            rmSync(added);
        }, 400);
        setTimeout(() => {
            expect(listener).toHaveBeenCalledTimes(1);
            expect(listener).toHaveBeenCalledWith(new Set(), new Set([original, added]));
            listener.mockReset();
        }, 700);
        setTimeout(() => {
            worker.stop();
            done();
        }, 800);
    });
});

it('keeps a newer move when directory reads return older snapshots of both storages', async () => {
    const listener = jest.fn().mockResolvedValue(undefined);
    const source = new StorageMonitor('test/storage1', 60, listener);
    const destination = new StorageMonitor('test/storage2', 60, listener);
    const before = 'test/storage1/test-movie.mp4';
    const after = 'test/storage2/moved.mp4';
    try {
        const scan = Promise.all([source.start(), destination.start()]);
        await source.rename(before, after, destination);
        const [oldPaths, newPaths] = await scan;
        expect(oldPaths.has(before)).toBe(false);
        expect(newPaths.has(after)).toBe(true);
        expect(listener.mock.calls.filter(([added]) => added.has(after))).toHaveLength(1);
        expect(listener.mock.calls.some(([added]) => added.has(before))).toBe(false);
    } finally {
        source.stop();
        destination.stop();
    }
});

it('does not restore files or start a timer when a stopped scan finishes late', async () => {
    const listener = jest.fn().mockResolvedValue(undefined);
    const worker = new StorageMonitor('test/storage1', 60, listener);
    const scan = worker.start();
    worker.stop();
    await scan;
    expect(worker.getStatus()).toEqual({ status: 'stopped', size: 0 });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(new Set(), new Set());
});
