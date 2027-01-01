import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import StorageMonitor, { getExtension, readDir } from './StorageMonitor';
import * as identity from './VideoIdentity';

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

    it('publishes one snapshot for additions, removals and same-path replacements', async () => {
        const inspect = jest.spyOn(identity, 'readVideoInfoAsync').mockResolvedValue({});
        const publish = jest.fn();
        const monitor = new StorageMonitor([root], undefined, publish);
        try {
            await monitor.scan();
            expect(publish.mock.calls[0][0].videos).toHaveLength(2);
            writeFileSync(added, 'file');
            writeFileSync(original, 'updated');
            await monitor.scan();
            expect(publish.mock.calls[1][0].videos).toHaveLength(3);
            expect(inspect).toHaveBeenCalledTimes(5);
            rmSync(added);
            rmSync(original);
            await monitor.scan();
            expect(monitor.getStatus()[root]).toEqual({ size: 1, status: 'waiting' });
            expect(publish.mock.calls[2][0].videos).toHaveLength(1);
        } finally {
            monitor.stop();
            inspect.mockRestore();
        }
    });
    it('does not publish a stopped or superseded scan', async () => {
        const inspect = jest.spyOn(identity, 'readVideoInfoAsync').mockResolvedValue({});
        const publish = jest.fn();
        const monitor = new StorageMonitor([root], undefined, publish);
        await Promise.all([monitor.scan(), monitor.scan()]);
        expect(publish).toHaveBeenCalledTimes(1);
        const scan = monitor.scan();
        monitor.stop();
        await scan;
        expect(publish).toHaveBeenCalledTimes(1);
        expect(monitor.getStatus()).toEqual({});
        inspect.mockRestore();
    });
});
