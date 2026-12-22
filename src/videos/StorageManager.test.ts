import { cpSync, existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parsePath } from '../utils/PathUtils';
import { initialize as initializeMetaManager, useMetaManager } from './MetaManager';
import { useStorageManager } from './StorageManager';

describe('StorageManager', () => {
    initializeMetaManager();
    const storageManager = useStorageManager();
    const storageListener = jest.fn();
    storageManager.add('./test/storage1', storageListener);
    storageManager.add('./test/storage2', storageListener);

    afterAll(() => {
        useMetaManager().stopMonitoring();
        useStorageManager().stopAllMonitors();
    });

    describe('rename', () => {
        const storageManager = useStorageManager();
        it("should be rejected when srcPath doesn't exist", (done) => {
            const srcPath = './test/dummy.mp4';
            const destPath = './test/storage1/test-movie-renamed.mp4';
            storageManager.rename(srcPath, destPath).catch((error) => {
                expect(error).toBeInstanceOf(Error);
                expect(error.message).toContain("does't exist");
                expect(error.code).toBe('ENOENT');
                done();
            });
        });

        it('should be rejected when destPath exists', (done) => {
            const srcPath = './test/storage1/test-movie.mp4';
            const destPath = './test/storage1/test-movie.mp4';
            storageManager.rename(srcPath, destPath).catch((error) => {
                expect(error).toBeInstanceOf(Error);
                expect(error.message).toContain('exists already');
                expect(error.code).toBe('EEXIST');
                done();
            });
        });

        it('should be rejected when srcMonitor not found', (done) => {
            const srcPath = './test/storage3/test-movie.mp4';
            const destPath = './test/storage1/test-movie-renamed.mp4';
            storageManager.rename(srcPath, destPath).catch((error) => {
                expect(error).toBeInstanceOf(Error);
                expect(error.message).toContain('srcMonitor not found');
                expect(error.code).toBe('ENOENT');
                done();
            });
        });

        it('should be rejected when destMonitor not found', (done) => {
            const srcPath = './test/storage1/test-movie.mp4';
            const destPath = './test/storage3/test-movie-renamed.mp4';
            storageManager.rename(srcPath, destPath).catch((error) => {
                expect(error).toBeInstanceOf(Error);
                expect(error.message).toContain('destMonitor not found');
                expect(error.code).toBe('ENOENT');
                done();
            });
        });
    });

    describe('renameFileAndMetaDir', () => {
        const storageManager = useStorageManager();
        const metaManager = useMetaManager();
        it('renames the video and removes its old metadata directory', () => {
            const tmp = mkdtempSync(join(tmpdir(), 'home-tube-rename-'));
            try {
                const source = 'test/storage1/test-movie.mp4';
                const srcPath = join(tmp, 'test-movie.mp4');
                const destPath = join(tmp, 'test-movie-renamed.mp4');
                cpSync(source, srcPath);
                cpSync(parsePath(source).metaDir, parsePath(srcPath).metaDir, { recursive: true });
                storageManager.renameFileAndMetaDir(srcPath, destPath);
                expect(existsSync(destPath)).toBe(true);
                expect(existsSync(parsePath(srcPath).metaDir)).toBe(false);
                expect(metaManager.getRequiredMeta(destPath)?.name).toBe('test-movie-renamed.mp4');
            } finally {
                rmSync(tmp, { recursive: true });
            }
        });
    });

    describe('move', () => {
        const storageManager = useStorageManager();
        it('delegates to rename', async () => {
            const spy = jest.spyOn(storageManager, 'rename').mockResolvedValue();
            await storageManager.move('a.mp4', 'b.mp4');
            expect(spy).toHaveBeenCalledWith('a.mp4', 'b.mp4');
        });
    });
});
