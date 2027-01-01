import { randomUUID } from 'node:crypto';
import fs, {
    copyFileSync,
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { parsePath } from '../utils/PathUtils';
import * as paths from '../utils/PathUtils';
import * as media from '../videos/VideoIdentity';
import { main } from './cli';
import { runMigration } from './run';

const fixture = 'test/storage1/test-movie.mp4';
let area: string, root: string, backup: string, file: string, legacy: string, marker: string;
const details = { stars: 4, tags: ['trip'], unknown: { mp4: 'keep' } };
const data = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const text = (path: string) => readFileSync(path, 'utf8');
const target = () => join(root, '.home-tube', data(join(backup, 'plan.json')).entries[0].id);
const invoke = (...args: string[]) => JSON.parse(main([root, ...args, '--backup', backup]));

beforeEach(() => {
    area = fs.realpathSync.native(mkdtempSync(join(tmpdir(), 'home-tube-migration-')));
    root = join(area, 'library');
    backup = join(area, 'backup');
    marker = join(root, '.home-tube', 'migration.json');
    file = join(root, 'converted.mp4');
    legacy = parsePath(file).metaDir;
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, 'snapshot.jpg'), 'chosen');
    writeFileSync(join(legacy, 'thumbnails_000.jpg'), 'preview');
    writeFileSync(join(legacy, 'converted.mp4'), 'obsolete');
    writeFileSync(join(legacy, 'properties.json'), JSON.stringify({ ...details, mp4: 'queued' }));
    writeFileSync(join(legacy, 'meta.json'), JSON.stringify({ name: basename(file), vcodec: 'obsolete', fileSize: 10, extra: true }));
    copyFileSync(fixture, file);
});
afterEach(() => {
    jest.restoreAllMocks();
    rmSync(area, { recursive: true, force: true });
});

it('checks without writes, migrates an already optimized MP4 at the same path and restores the original bytes', () => {
    const before = statSync(legacy);
    expect(invoke()).toMatchObject({ ready: 1, held: 0, conversions: 1, reclaimBytes: 8 });
    expect(statSync(legacy).mtimeMs).toBe(before.mtimeMs);
    expect(existsSync(backup)).toBe(false);
    expect(invoke('--apply')).toMatchObject({ status: 'complete', completed: 1 });
    const moved = target();
    expect(existsSync(legacy)).toBe(false);
    expect(media.readVideoId(file)).toBe(basename(moved));
    expect(data(join(moved, 'meta.json'))).toEqual(media.probeVideoMeta(file));
    expect(data(join(moved, 'properties.json'))).toEqual(details);
    expect(text(join(moved, 'snapshot.jpg'))).toBe('chosen');
    expect(text(join(moved, 'thumbnails_000.jpg'))).toBe('preview');
    expect(existsSync(join(moved, 'converted.mp4'))).toBe(false);
    const written = statSync(file);
    expect(invoke('--apply')).toMatchObject({ ready: 0, unchanged: 1 });
    expect(statSync(file).ino).toBe(written.ino);
    expect(invoke('--rollback')).toMatchObject({ status: 'restored' });
    expect(readFileSync(file).equals(readFileSync(fixture))).toBe(true);
    expect(data(join(legacy, 'properties.json'))).toEqual({ ...details, mp4: 'queued' });
    expect(text(join(legacy, 'converted.mp4'))).toBe('obsolete');
    expect(existsSync(marker)).toBe(false);
}, 30000);

describe('journal and selection boundaries', () => {
    beforeEach(() => {
        writeFileSync(file, 'legacy');
        jest.spyOn(media, 'readVideoId').mockImplementation((path) => (text(path) === 'legacy' ? undefined : text(path)));
        jest.spyOn(media, 'assertCanWriteVideoId').mockImplementation(() => {});
        jest.spyOn(media, 'writeVideoId').mockImplementation((_, output, id) => writeFileSync(output, id, { flag: 'wx' }));
        jest.spyOn(media, 'probeVideoMeta').mockImplementation((path) => ({
            name: basename(path),
            fileSize: statSync(path).size,
            length: 1,
            duration: '0:01',
            vcodec: 'new',
            width: 200,
            height: 100,
        }));
    });
    const interrupt = (stop: number, mode: 'apply' | 'rollback' = 'apply') => {
        expect(() =>
            runMigration({ root, backup, mode }, (step) => {
                if (step === stop) throw new Error('interrupted');
            })
        ).toThrow('interrupted');
        expect(existsSync(marker)).toBe(true);
    };
    it.each([1, 2, 3, 4, 5])('resumes after forward step %d and after the corresponding rollback step', (step) => {
        interrupt(step);
        const moved = target();
        expect(() => invoke('--apply')).toThrow('Pending migration');
        expect(invoke('--resume')).toMatchObject({ status: 'complete' });
        expect(text(file)).toBe(basename(moved));
        expect(data(join(moved, 'meta.json')).extra).toBeUndefined();
        expect(data(join(moved, 'properties.json'))).toEqual(details);
        expect(existsSync(join(moved, 'converted.mp4'))).toBe(false);
        expect(media.writeVideoId).toHaveBeenCalledTimes(1);
        interrupt(step - 1, 'rollback');
        expect(invoke('--rollback').status).toBe('restored');
        expect(text(file)).toBe('legacy');
        expect(text(join(legacy, 'converted.mp4'))).toBe('obsolete');
        expect(data(join(legacy, 'meta.json')).extra).toBe(true);
    });
    it.each([true, false])('only reclaims its own empty staging directory on resume (empty=%s)', (empty) => {
        const unrelated = join(root, '.home-tube', '.migrate-abc123');
        mkdirSync(unrelated);
        const skipCleanup = jest.spyOn(fs, 'rmSync').mockImplementationOnce(() => {});
        interrupt(2);
        skipCleanup.mockRestore();
        const stage = readdirSync(join(root, '.home-tube')).find((name) => name.startsWith('.migrate-') && name !== basename(unrelated))!;
        const prior = join(root, '.home-tube', stage);
        if (!empty) writeFileSync(join(prior, 'unconfirmed'), 'inspect me');
        expect(invoke('--resume')).toMatchObject({ status: 'complete' });
        expect(existsSync(prior)).toBe(!empty);
        expect(existsSync(unrelated)).toBe(true);
    });
    it.each(['available', 'unavailable', 'queued', 'processing', undefined])('preserves nullable and unknown fields for mp4=%s', (mp4) => {
        writeFileSync(join(legacy, 'properties.json'), JSON.stringify({ ...details, stars: null, mp4 }));
        unlinkSync(join(legacy, 'meta.json'));
        invoke('--apply');
        expect(data(join(target(), 'properties.json'))).toEqual({ ...details, stars: null });
        expect(data(join(target(), 'meta.json')).vcodec).toBe('new');
        expect(existsSync(join(target(), 'converted.mp4'))).toBe(false);
        invoke('--rollback');
        expect(existsSync(join(legacy, 'meta.json'))).toBe(false);
    });
    it('keeps the original UUID and conversion until metadata regeneration succeeds', () => {
        const id = randomUUID();
        writeFileSync(file, id);
        jest.mocked(media.probeVideoMeta).mockImplementationOnce(() => {
            throw new Error('probe failed');
        });
        expect(() => invoke('--apply')).toThrow('probe failed');
        expect(text(join(target(), 'converted.mp4'))).toBe('obsolete');
        expect(invoke('--resume').status).toBe('complete');
        expect(text(file)).toBe(id);
        expect(media.writeVideoId).not.toHaveBeenCalled();
    });
    it('holds unsafe remux results before publication and continues with other eligible videos', () => {
        const other = join(root, 'second.mp4');
        copyFileSync(file, other);
        mkdirSync(parsePath(other).metaDir);
        jest.mocked(media.writeVideoId).mockImplementationOnce(() => {
            throw new media.UnsupportedRemuxError('unsafe');
        });
        expect(invoke('--apply')).toMatchObject({ held: 1, completed: 1 });
        expect(text(file)).toBe('legacy');
        expect(media.isVideoId(text(other))).toBe(true);
        expect(text(join(legacy, 'converted.mp4'))).toBe('obsolete');
        expect(existsSync(marker)).toBe(false);
        invoke('--rollback');
        expect(text(other)).toBe('legacy');
    });
    it.each(['marker', 'lock'])('recovers when publication of the %s fails', (kind) => {
        const rename = renameSync;
        const failure = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (kind === 'marker' ? basename(String(to)) === 'migration.json' : basename(String(to)).startsWith('.running-'))
                throw new Error('publication failed');
            rename(from, to);
        });
        expect(() => invoke('--apply')).toThrow('publication failed');
        expect(existsSync(marker)).toBe(false);
        expect(text(file)).toBe('legacy');
        failure.mockRestore();
        expect(invoke(kind === 'marker' ? '--resume' : '--apply').completed).toBe(1);
    });
    it('resumes an incomplete metadata backup without mixing partial files into the snapshot', () => {
        const copy = copyFileSync;
        const failure = jest.spyOn(fs, 'copyFileSync').mockImplementation((from, to, flags) => {
            copy(from, to, flags);
            if (basename(String(from)) === 'snapshot.jpg') throw new Error('partial copy');
        });
        expect(() => invoke('--apply')).toThrow('partial copy');
        expect(text(file)).toBe('legacy');
        failure.mockRestore();
        expect(invoke('--resume').completed).toBe(1);
        expect(text(join(target(), 'snapshot.jpg'))).toBe('chosen');
    });
    it('checks backup change times even when file size and modification time were restored', () => {
        const copy = copyFileSync;
        jest.spyOn(fs, 'copyFileSync').mockImplementation((from, to, flags) => {
            copy(from, to, flags);
            fs.utimesSync(to, 100, 100);
        });
        interrupt(3);
        const saved = join(backup, basename(target()), 'original.mp4');
        const before = statSync(saved);
        writeFileSync(saved, 'edited');
        fs.utimesSync(saved, 100, 100);
        expect(statSync(saved).mtimeMs).toEqual(before.mtimeMs);
        expect(statSync(saved).size).toEqual(before.size);
        expect(() => invoke('--resume')).toThrow('Backup changed');
        expect(text(join(target(), 'converted.mp4'))).toBe('obsolete');
    });
    it.each(['UUID', 'normalized name'])('checks for a new %s collision before resuming', (kind) => {
        interrupt(3);
        const other = join(root, 'second.mp4');
        if (kind === 'UUID') copyFileSync(file, other);
        else {
            writeFileSync(other, 'legacy');
            // Simulate a normalization-sensitive volume on a host that may collapse both spellings.
            const parse = parsePath;
            jest.spyOn(paths, 'parsePath').mockImplementation((path) => (path === other ? parse(file) : parse(path)));
        }
        expect(() => invoke('--resume')).toThrow(kind === 'UUID' ? 'Duplicate UUID' : 'Ambiguous normalized name');
        expect(text(join(target(), 'converted.mp4'))).toBe('obsolete');
        unlinkSync(other);
        expect(invoke('--resume').completed).toBe(1);
    });
    it('refuses to rekey a potentially shared UUID while a sibling is unreadable', () => {
        const id = randomUUID();
        writeFileSync(file, id);
        const sibling = join(root, 'second.mp4');
        copyFileSync(file, sibling);
        const shared = join(root, '.home-tube', id);
        unlinkSync(join(legacy, 'converted.mp4'));
        renameSync(legacy, shared);
        jest.mocked(media.readVideoId).mockImplementation((p) => {
            if (p === sibling) throw new Error('Cannot read');
            return text(p);
        });
        expect(() => invoke('--split', basename(file), '--apply')).toThrow('sibling is unreadable');
        expect(text(file)).toBe(id);
        expect(data(join(shared, 'properties.json')).stars).toBe(4);
    });
    it('refuses later changes to the deletion candidate on resume', () => {
        interrupt(4);
        const where = join(target(), 'converted.mp4');
        renameSync(where, join(area, 'other'));
        writeFileSync(where, 'replaced');
        expect(() => invoke('--resume')).toThrow('changed');
        expect(text(where)).toBe('replaced');
    });
    it('refuses a modified backup and leaves the managed conversion alone', () => {
        interrupt(4);
        writeFileSync(join(backup, basename(target()), 'original.mp4'), 'edited');
        expect(() => invoke('--resume')).toThrow('Backup changed');
        expect(text(join(target(), 'converted.mp4'))).toBe('obsolete');
    });
    it('rejects symlinked homes, nested migration targets and a read-only movie', () => {
        fs.chmodSync(file, 0o444);
        expect(invoke('--apply')).toMatchObject({ held: 1, ready: 0 });
        fs.chmodSync(file, 0o644);
        const home = join(root, '.home-tube');
        const elsewhere = join(area, 'outside');
        renameSync(home, elsewhere);
        symlinkSync(elsewhere, home, 'dir');
        expect(() => invoke('--apply')).toThrow();
        expect(existsSync(backup)).toBe(false);
        expect(() => main([legacy, '--apply', '--backup', backup])).toThrow();
    });
    it.each(['same root', 'other root'])('refuses to associate a moved tagged video with unrelated legacy metadata (%s)', (location) => {
        const id = randomUUID();
        writeFileSync(file, id);
        const previousParent = join(location === 'same root' ? root : area, 'original');
        const previousFolder = join(previousParent, '.home-tube', id);
        mkdirSync(previousFolder, { recursive: true });
        writeFileSync(join(previousFolder, 'properties.json'), '{"stars":5}');
        const config = join(area, 'config.json');
        writeFileSync(config, JSON.stringify({ storages: [{ path: root }, { path: previousParent }] }));
        const args = location === 'same root' ? [] : ['--config', config];
        const blocked = invoke('--apply', ...args);
        expect(blocked).toMatchObject({ ready: 0, unchanged: 0, conversions: 0 });
        expect(blocked.reports).toContainEqual(
            expect.objectContaining({ path: basename(file), status: 'held', reason: expect.stringContaining(previousFolder) })
        );
        expect(text(join(legacy, 'converted.mp4'))).toBe('obsolete');
        expect(data(join(legacy, 'properties.json')).stars).toBe(4);
        expect(data(join(previousFolder, 'properties.json')).stars).toBe(5);
        expect(existsSync(backup)).toBe(false);
        // Even a local UUID folder must not hide an ambiguous second copy.
        renameSync(legacy, join(root, '.home-tube', id));
        expect(invoke('--apply', ...args)).toMatchObject({ ready: 0, unchanged: 0 });
        expect(existsSync(backup)).toBe(false);
    });
    it('detects a duplicate across configured roots and never writes to the other root', () => {
        const other = join(area, 'other');
        mkdirSync(other);
        const config = join(area, 'config.json');
        writeFileSync(config, JSON.stringify({ storages: [{ path: root }, { path: other }] }));
        const id = randomUUID();
        writeFileSync(file, id);
        writeFileSync(join(other, 'copy.mp4'), id);
        expect(invoke('--config', config, '--apply')).toMatchObject({ held: 1, ready: 0 });
        expect(readdirSync(other)).toEqual(['copy.mp4']);
        expect(text(join(legacy, 'converted.mp4'))).toBe('obsolete');
    });
    it('rolls back a partial migration without first requiring successful resumption', () => {
        interrupt(3);
        invoke('--rollback');
        expect(text(file)).toBe('legacy');
        expect(data(join(legacy, 'properties.json')).mp4).toBe('queued');
        expect(existsSync(marker)).toBe(false);
    });
    it('never overwrites later edits during rollback', () => {
        invoke('--apply');
        const props = join(target(), 'properties.json');
        writeFileSync(props, '{"stars":3}');
        expect(() => invoke('--rollback')).toThrow('changed');
        expect(data(props)).toEqual({ stars: 3 });
        expect(existsSync(marker)).toBe(false);
    });
    it('requires explicit registration then splits only the selected duplicate', () => {
        rmSync(legacy, { recursive: true });
        expect(invoke('--apply')).toMatchObject({ ready: 0, held: 1 });
        expect(text(file)).toBe('legacy');
        invoke('--register', basename(file), '--apply');
        const original = target();
        writeFileSync(join(original, 'properties.json'), JSON.stringify(details));
        const other = join(root, 'duplicate.mp4');
        copyFileSync(file, other);
        backup = join(area, 'second');
        expect(invoke('--apply')).toMatchObject({ ready: 0, held: 2 });
        invoke('--apply', '--split', basename(other));
        expect(text(file)).toBe(basename(original));
        expect(text(other)).toBe(basename(target()));
        expect(text(other)).not.toBe(text(file));
        expect(data(join(target(), 'properties.json'))).toEqual(details);
        expect(data(join(original, 'properties.json'))).toEqual(details);
        invoke('--rollback');
        expect(text(other)).toBe(text(file));
    });
    it('refuses to roll back a split when the shared metadata has been edited', () => {
        const id = randomUUID();
        writeFileSync(file, id);
        const sibling = join(root, 'second.mp4');
        copyFileSync(file, sibling);
        const shared = join(root, '.home-tube', id);
        unlinkSync(join(legacy, 'converted.mp4'));
        renameSync(legacy, shared);
        invoke('--split', basename(sibling), '--apply');
        const split = target();
        const tags = data(join(split, 'properties.json'));
        writeFileSync(join(shared, 'properties.json'), '{"stars":1}');
        expect(() => invoke('--rollback')).toThrow('changed');
        expect(data(join(shared, 'properties.json'))).toEqual({ stars: 1 });
        expect(data(join(split, 'properties.json'))).toEqual(tags);
        expect(text(sibling)).toBe(basename(split));
        expect(existsSync(marker)).toBe(false);
    });
    it.each(['meta.json', 'properties.json', 'converted.mp4'])('holds noncanonical spellings of %s before any writes', (name) => {
        const alias = join(legacy, name.toUpperCase());
        renameSync(join(legacy, name), alias);
        const bytes = text(alias);
        expect(invoke('--apply')).toMatchObject({ ready: 0, held: 1, conversions: 0 });
        expect(text(alias)).toBe(bytes);
        expect(text(file)).toBe('legacy');
        expect(existsSync(backup)).toBe(false);
    });
    it('holds invalid properties, links and orphan metadata without touching other files', () => {
        writeFileSync(join(legacy, 'properties.json'), '{');
        expect(invoke('--apply')).toMatchObject({ held: 1, ready: 0 });
        writeFileSync(join(legacy, 'properties.json'), '{}');
        const where = join(legacy, 'converted.mp4');
        unlinkSync(where);
        linkSync(file, where);
        expect(invoke('--apply')).toMatchObject({ held: 1, ready: 0 });
        unlinkSync(where);
        symlinkSync(file, where);
        expect(invoke('--apply')).toMatchObject({ held: 1, ready: 0 });
        renameSync(file, join(area, 'outside.mp4'));
        expect(invoke('--apply')).toMatchObject({ held: 1, ready: 0 });
        expect(readdirSync(legacy)).toContain('converted.mp4');
        expect(existsSync(backup)).toBe(false);
    });
    it('creates private backup parents only for an actual migration and reuses them for recovery', () => {
        const parent = join(area, 'backups');
        backup = join(parent, 'library A', 'run-01');
        expect(invoke('--dry-run').ready).toBe(1);
        expect(() => invoke('--resume')).toThrow();
        expect(() => invoke('--rollback')).toThrow();
        expect(existsSync(parent)).toBe(false);
        expect(invoke('--apply').completed).toBe(1);
        for (const path of [parent, join(parent, 'library A'), backup]) {
            expect(statSync(path).mode & 0o077).toBe(0);
        }
        expect(invoke('--resume').status).toBe('complete');
        expect(invoke('--rollback').status).toBe('restored');
        expect(text(file)).toBe('legacy');
        expect(() => invoke('--apply')).toThrow('empty backup');
    });
    it('rejects missing parents under watched roots even through a directory alias', () => {
        const other = join(area, 'other');
        const alias = join(area, 'alias');
        const config = join(area, 'config.json');
        mkdirSync(other);
        symlinkSync(other, alias, 'dir');
        writeFileSync(config, JSON.stringify({ storages: [{ path: root }, { path: other }] }));
        backup = join(alias, 'nested', 'backup');
        expect(() => invoke('--apply', '--config', config)).toThrow('Overlapping');
        expect(readdirSync(other)).toEqual([]);
        backup = join(file, 'backup');
        expect(() => invoke('--apply')).toThrow();
        expect(text(file)).toBe('legacy');
        expect(existsSync(marker)).toBe(false);
    });
    it('rejects ambiguous arguments, overlapping paths and insufficient storage before writing', () => {
        expect(() => invoke('--apply', '--dry-run')).toThrow('home-tube-migrate');
        expect(() => invoke('--register', '../outside.mp4')).toThrow('relative path');
        expect(() => main([root, '--apply', '--backup', join(root, 'unsafe')])).toThrow('Overlapping');
        const config = join(area, 'config.json');
        writeFileSync(config, JSON.stringify({ storages: [{ path: root }, { path: area }] }));
        expect(() => invoke('--config', config)).toThrow('Overlapping');
        jest.spyOn(fs, 'statfsSync').mockImplementation(() => {
            throw new Error('No space');
        });
        const parent = join(area, 'missing');
        backup = join(parent, 'nested', 'backup');
        expect(() => invoke('--apply')).toThrow('No space');
        expect(existsSync(parent)).toBe(false);
        expect(existsSync(backup)).toBe(false);
        expect(existsSync(marker)).toBe(false);
    });
});
