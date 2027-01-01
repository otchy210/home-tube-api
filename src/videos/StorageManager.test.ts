import { useStorageManager } from './StorageManager';
describe('StorageManager', () => {
    const storage = useStorageManager();
    it('does not move a missing source or overwrite an existing video', async () => {
        const src = 'test/storage1/test-movie.mp4';
        await expect(storage.rename('test/dummy.mp4', src)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(storage.rename(src, src)).rejects.toMatchObject({ code: 'EEXIST' });
    });
    it('does not move an unregistered video', async () => {
        await expect(storage.rename('test/storage1/test-movie.mp4', 'test/storage1/new.mp4')).rejects.toMatchObject({ code: 'EROFS' });
    });
    it('delegates move to rename', async () => {
        const rename = jest.spyOn(storage, 'rename').mockResolvedValue();
        await storage.move('a.mp4', 'b.mp4');
        expect(rename).toHaveBeenCalledWith('a.mp4', 'b.mp4');
    });
});
