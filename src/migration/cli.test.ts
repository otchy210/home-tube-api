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
import os, { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import * as atomic from '../utils/atomicWrite';
import { parsePath } from '../utils/PathUtils';
import * as paths from '../utils/PathUtils';
import * as media from '../videos/VideoIdentity';
import { main } from './cli';
import * as files from './files';
import { runMigration } from './run';

const fixture = 'test/storage1/test-movie.mp4';
let area: string, root: string, backup: string, file: string, legacy: string, marker: string;
const details = { stars: 4, tags: ['trip'], unknown: { mp4: 'keep' } };
const data = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const text = (path: string) => readFileSync(path, 'utf8');
const target = () => join(root, '.home-tube', data(join(backup, 'plan.json')).entries[0].id);
const progress = () => join(backup, basename(target()), 'progress.json');
const invoke = (...args: string[]) => JSON.parse(main([root, ...args, '--backup', backup]));

// Leave a real write-ahead record for step 2, just before the directory rename.
const interruptBeforeFolderMove = () => {
    const rename = renameSync;
    const failure = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (from === legacy) throw new Error('interrupted');
        rename(from, to);
    });
    expect(() => invoke('--apply')).toThrow('interrupted');
    failure.mockRestore();
    expect(data(progress())).toMatchObject({ state: { step: 1 }, next: { step: 2 } });
};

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
    expect(invoke('--rollback', '--dry-run')).toMatchObject({ dryRun: true, canRollback: true, ready: 1, blocked: 0 });
    expect(statSync(file).ino).toBe(written.ino);
    expect(invoke('--rollback')).toMatchObject({ status: 'restored' });
    expect(readFileSync(file).equals(readFileSync(fixture))).toBe(true);
    expect(data(join(legacy, 'properties.json'))).toEqual({ ...details, mp4: 'queued' });
    expect(text(join(legacy, 'converted.mp4'))).toBe('obsolete');
    expect(existsSync(marker)).toBe(false);
}, 30000);

it.each(['native', 'legacy'])(
    'rebuilds the %s tagged MP4 after a ctime change without replacing it again',
    (editor) => {
        if (editor === 'legacy') {
            const write = media.writeVideoId;
            jest.spyOn(media, 'writeVideoId').mockImplementationOnce((input, output, id, ffmpeg) => write(input, output, id, ffmpeg, true));
        }
        interruptBeforeFolderMove();
        if (editor === 'legacy') {
            jest.restoreAllMocks();
            const record = data(progress());
            delete record.editor;
            writeFileSync(progress(), JSON.stringify(record));
        }
        const id = basename(target());
        const before = statSync(file, { bigint: true });
        fs.chmodSync(file, 0o600);
        const after = statSync(file, { bigint: true });
        expect(after.ctimeNs).not.toEqual(before.ctimeNs);
        expect(after.mtimeNs).toEqual(before.mtimeNs);
        expect(invoke('--resume')).toMatchObject({ status: 'complete', completed: 1 });
        expect(statSync(file, { bigint: true }).ino).toEqual(before.ino);
        expect(media.readVideoId(file)).toBe(id);
        expect(data(progress()).state.source.changed).toBe(String(after.ctimeNs));
        expect(data(join(target(), 'properties.json'))).toEqual(details);
        expect(existsSync(marker)).toBe(false);
        fs.chmodSync(file, 0o640);
        fs.chmodSync(join(target(), 'meta.json'), 0o640);
        expect(invoke('--rollback').status).toBe('restored');
        expect(readFileSync(file).equals(readFileSync(fixture))).toBe(true);
    },
    60000
);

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
    describe('rollback preview', () => {
        const preview = (warn = jest.fn()) => JSON.parse(main([root, '--dry-run', '--rollback', '--backup', backup], warn));
        // Include directory times to detect even a transient lock or staging directory.
        const tree = (dir: string): unknown => {
            const { ino, mtimeNs, ctimeNs } = statSync(dir, { bigint: true });
            const entries = readdirSync(dir, { withFileTypes: true }).map((e) => {
                const path = join(dir, e.name);
                return [e.name, e.isDirectory() ? tree(path) : [files.regular(path), readFileSync(path)]];
            });
            return { ino, mtimeNs, ctimeNs, entries };
        };
        it('verifies ctime changes privately and leaves the entire library and backup unchanged', () => {
            invoke('--apply');
            fs.chmodSync(file, 0o600);
            fs.chmodSync(join(target(), 'meta.json'), 0o640);
            const before = tree(area);
            const warn = jest.fn();
            const write = jest.spyOn(atomic, 'writeJson');
            expect(preview(warn)).toMatchObject({
                dryRun: true,
                planStatus: 'complete',
                canRollback: true,
                ready: 1,
                blocked: 0,
                unchanged: 0,
                reports: [{ path: basename(file), status: 'ready' }],
            });
            expect(warn).not.toHaveBeenCalled();
            expect(write).not.toHaveBeenCalled();
            expect(media.writeVideoId).toHaveBeenCalledTimes(2);
            expect(existsSync(jest.mocked(media.writeVideoId).mock.calls[1][1])).toBe(false);
            expect(tree(area)).toEqual(before);
            expect(invoke('--rollback').status).toBe('restored');
            expect(preview()).toMatchObject({ planStatus: 'restored', ready: 0, unchanged: 1, blocked: 0 });
        });
        it('reports all conflicts alongside ready entries without publishing a marker', () => {
            for (const name of ['other.mp4', 'third.mp4']) {
                const other = join(root, name);
                copyFileSync(file, other);
                mkdirSync(parsePath(other).metaDir);
            }
            invoke('--apply');
            const props = join(target(), 'properties.json');
            renameSync(props, join(area, 'old.json'));
            writeFileSync(props, '{"stars":3}');
            const other = text(join(root, 'other.mp4'));
            fs.chmodSync(join(backup, other, 'original.mp4'), 0o400);
            const before = tree(area);
            const warn = jest.fn();
            expect(preview(warn)).toMatchObject({
                canRollback: false,
                ready: 1,
                blocked: 2,
                unchanged: 0,
                reports: [
                    { path: basename(file), status: 'blocked', reason: expect.stringMatching(/properties.json.*file replaced.*size changed/) },
                    { path: 'other.mp4', status: 'blocked', reason: expect.stringMatching(/Backup changed.*original.mp4/) },
                    { path: 'third.mp4', status: 'ready' },
                ],
            });
            expect(warn).toHaveBeenCalledTimes(2);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('[WARN] converted.mp4:'));
            expect(tree(area)).toEqual(before);
        });
        it.each(['apply', 'rollback'] as const)('resolves a pending %s step in memory and skips untouched entries', (mode) => {
            const other = join(root, 'second.mp4');
            copyFileSync(file, other);
            mkdirSync(parsePath(other).metaDir);
            if (mode === 'rollback') {
                invoke('--apply');
                interrupt(0, 'rollback');
            } else interrupt(4);
            const before = tree(area);
            expect(preview()).toMatchObject({
                planStatus: mode === 'apply' ? 'running' : 'restoring',
                canRollback: true,
                ready: 1,
                unchanged: 1,
                reports: [{ status: 'ready' }, { status: 'unchanged' }],
            });
            expect(tree(area)).toEqual(before);
            expect(invoke('--rollback').status).toBe('restored');
        });
        it('does not mark a held original as a conflict', () => {
            jest.mocked(media.writeVideoId).mockImplementationOnce(() => {
                throw new media.UnsupportedRemuxError('unsafe');
            });
            invoke('--apply');
            const warn = jest.fn();
            expect(preview(warn)).toMatchObject({ ready: 0, blocked: 0, unchanged: 1, reports: [{ status: 'unchanged', reason: 'unsafe' }] });
            expect(warn).not.toHaveBeenCalled();
        });
        it('accounts for restored conversions while staging a video and across entries in reverse order', () => {
            const other = join(root, 'other.mp4');
            copyFileSync(file, other);
            const folder = parsePath(other).metaDir;
            mkdirSync(folder);
            for (const dir of [legacy, folder]) writeFileSync(join(dir, 'converted.mp4'), Buffer.alloc(200));
            invoke('--apply');
            const space = jest.spyOn(files, 'requireSpace').mockImplementation((_, bytes) => {
                if (bytes > 350) throw new Error('Insufficient free space');
            });
            expect(preview()).toMatchObject({
                canRollback: false,
                reports: [
                    { path: basename(file), status: 'blocked', reason: 'Insufficient free space' },
                    { path: basename(other), status: 'ready' },
                ],
            });
            expect(space.mock.calls[0][1]).toBe(200 + 'legacy'.length);
            expect(space.mock.calls[1][1]).toBeGreaterThan(400);
        });
        it('checks journal writability even when only finalizing an interrupted restore', () => {
            invoke('--apply');
            interrupt(0, 'rollback');
            const dir = join(backup, basename(target()));
            fs.chmodSync(dir, 0o500);
            try {
                expect(preview()).toMatchObject({ canRollback: false, blocked: 1 });
            } finally {
                fs.chmodSync(dir, 0o700);
            }
        });
        it.each(['lock', 'foreign marker', 'missing marker', 'missing journal', 'missing backup', 'probe', 'space'])('detects %s without writes', (kind) => {
            if (kind === 'missing marker') interrupt(2);
            else invoke('--apply');
            if (kind === 'lock') writeFileSync(join(backup, '.running-owner'), JSON.stringify({ host: os.hostname(), pid: process.pid }));
            if (kind === 'foreign marker') writeFileSync(marker, JSON.stringify({ id: randomUUID() }));
            if (kind === 'missing marker') unlinkSync(marker);
            if (kind === 'missing journal') unlinkSync(progress());
            if (kind === 'missing backup') unlinkSync(join(backup, basename(target()), 'original.mp4'));
            if (kind === 'probe') jest.mocked(media.readVideoId).mockReturnValueOnce(randomUUID());
            if (kind === 'space')
                jest.spyOn(fs, 'statfsSync').mockImplementation(() => {
                    throw new Error('Insufficient free space');
                });
            const before = tree(area);
            if (kind === 'lock') expect(() => preview()).toThrow('Another migration');
            else if (kind === 'foreign marker') expect(() => preview()).toThrow('different migration');
            else if (kind === 'missing marker') expect(() => preview()).toThrow('Missing migration marker');
            else expect(preview()).toMatchObject({ canRollback: false, blocked: 1, reports: [{ status: 'blocked', reason: expect.any(String) }] });
            expect(tree(area)).toEqual(before);
        });
        it('keeps rollback preview distinct from every other operation', () => {
            expect(main(['--help'])).toContain('--rollback [--dry-run]');
            expect(() => main([root, '--rollback', '--dry-run'])).toThrow('--backup');
            expect(() => invoke('--dry-run', '--resume')).toThrow('home-tube-migrate');
            expect(() => invoke('--rollback', '--dry-run', '--apply')).toThrow('home-tube-migrate');
            expect(() => invoke('--rollback', '--dry-run', '--register', basename(file))).toThrow('Select one operation');
            expect(() => invoke('--rollback', '--dry-run', '--split', basename(file))).toThrow('Select one operation');
            expect(existsSync(backup)).toBe(false);
        });
    });
    it.each([[], ['--dry-run']])('warns before application when the trial remux cannot preserve the video (%s)', (...flags) => {
        const warn = jest.fn();
        const before = statSync(file, { bigint: true });
        jest.mocked(media.writeVideoId).mockImplementationOnce((_, output) => {
            writeFileSync(output, 'partial');
            throw new media.UnsupportedRemuxError('Media streams changed during remuxing');
        });
        const result = JSON.parse(main([root, ...flags], warn));
        expect(warn).toHaveBeenCalledWith('[WARN] converted.mp4: Media streams changed during remuxing');
        expect(result).toMatchObject({
            ready: 0,
            held: 1,
            conversions: 0,
            reclaimBytes: 0,
            reports: [{ status: 'held', reason: 'Media streams changed during remuxing' }],
        });
        expect(result.backupBytes).toBeGreaterThan(before.size);
        expect(statSync(file, { bigint: true }).ctimeNs).toEqual(before.ctimeNs);
        expect(text(join(legacy, 'converted.mp4'))).toBe('obsolete');
        expect(readdirSync(area)).toEqual(['library']);
        expect(readdirSync(join(root, '.home-tube'))).toEqual([basename(legacy)]);
        expect(existsSync(jest.mocked(media.writeVideoId).mock.calls[0][1])).toBe(false);
    });
    it('warns when a second remux with the same UUID cannot reproduce the first one', () => {
        const warn = jest.fn();
        jest.mocked(media.writeVideoId)
            .mockImplementationOnce((_, out, id) => writeFileSync(out, id))
            .mockImplementationOnce((_, out, id) => writeFileSync(out, id + '!'));
        const result = JSON.parse(main([root, '--ffmpeg', 'example-ffmpeg'], warn));
        expect(result).toMatchObject({ ready: 1, held: 0, reports: [{ warning: expect.stringContaining('ctime') }] });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('[WARN] converted.mp4:'));
        const calls = jest.mocked(media.writeVideoId).mock.calls;
        expect(calls).toHaveLength(2);
        expect(calls[0][2]).toBe(calls[1][2]);
        for (const [input, output, , ffmpeg] of calls) {
            expect(input).toBe(file);
            expect(ffmpeg).toBe('example-ffmpeg');
            expect(output.startsWith(root)).toBe(false);
            expect(existsSync(output)).toBe(false);
        }
        expect(text(file)).toBe('legacy');
        expect(existsSync(marker)).toBe(false);
    });
    it('warns if only ctime changes on an earlier candidate during preview', () => {
        const other = join(root, 'other.mp4');
        writeFileSync(other, 'legacy');
        mkdirSync(parsePath(other).metaDir);
        jest.mocked(media.writeVideoId).mockImplementation((input, output, id) => {
            if (input === other) fs.chmodSync(file, 0o600);
            writeFileSync(output, id);
        });
        const warn = jest.fn();
        const result = JSON.parse(main([root], warn));
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('converted.mp4: Video ctime changed'));
        expect(result).toMatchObject({ ready: 1, held: 1, reports: [{ status: 'held' }, { status: 'ready' }] });
        expect(existsSync(marker)).toBe(false);
    });
    it('keeps preview files outside the library and backup even if TMPDIR points inside', () => {
        const tmp = jest.spyOn(os, 'tmpdir');
        for (const dir of [root, backup]) {
            if (dir === backup) mkdirSync(backup);
            tmp.mockReturnValue(dir);
            expect(invoke()).toMatchObject({ ready: 0, reports: [{ reason: expect.stringContaining('temporary directory') }] });
        }
        tmp.mockRestore();
        expect(media.writeVideoId).not.toHaveBeenCalled();
        expect(readdirSync(backup)).toEqual([]);
    });
    it.each([1, 2, 3, 4, 5])('resumes after forward step %d and after the corresponding rollback step', (step) => {
        interrupt(step);
        const moved = target();
        expect(() => invoke('--apply')).toThrow('Pending migration');
        expect(invoke('--resume')).toMatchObject({ status: 'complete' });
        expect(text(file)).toBe(basename(moved));
        expect(data(join(moved, 'meta.json')).extra).toBeUndefined();
        expect(data(join(moved, 'properties.json'))).toEqual(details);
        expect(existsSync(join(moved, 'converted.mp4'))).toBe(false);
        // A crash immediately after publishing the video leaves no recorded ctime.
        // In that case the second remux is a private comparison copy.
        expect(media.writeVideoId).toHaveBeenCalledTimes(step === 1 ? 2 : 1);
        interrupt(step - 1, 'rollback');
        const folder = step - 1 < 2 ? legacy : moved;
        fs.chmodSync(file, 0o600);
        for (const name of readdirSync(folder)) fs.chmodSync(join(folder, name), 0o640);
        expect(invoke('--rollback').status).toBe('restored');
        expect(text(file)).toBe('legacy');
        expect(text(join(legacy, 'converted.mp4'))).toBe('obsolete');
        expect(data(join(legacy, 'meta.json')).extra).toBe(true);
    });
    it('accepts only the published metadata location when ctime changes after the directory rename', () => {
        interrupt(2);
        const saved = data(progress());
        fs.chmodSync(file, 0o600);
        expect(invoke('--resume')).toMatchObject({ status: 'complete', completed: 1 });
        expect(data(progress()).state.source.changed).not.toBe(saved.state.source.changed);
        expect(existsSync(legacy)).toBe(false);
        expect(data(join(target(), 'properties.json'))).toEqual(details);
    });
    it.each([1, 5])('persists a verified ctime change immediately after saving step %d', (step) => {
        const write = atomic.writeJson;
        let changed = false;
        jest.spyOn(atomic, 'writeJson').mockImplementation((path, value) => {
            write(path, value);
            if (!changed && basename(path) === 'progress.json' && data(path).state.step === step) {
                changed = true;
                fs.chmodSync(file, 0o600);
            }
        });
        expect(invoke('--apply').completed).toBe(1);
        expect(changed).toBe(true);
        expect(media.writeVideoId).toHaveBeenCalledTimes(2);
        expect(data(progress()).state.source.changed).toBe(String(statSync(file, { bigint: true }).ctimeNs));
        expect(invoke('--rollback').status).toBe('restored');
    });
    it('compares an existing UUID directly with the original on both resume and rollback', () => {
        const id = randomUUID();
        writeFileSync(file, id);
        interruptBeforeFolderMove();
        fs.chmodSync(file, 0o600);
        expect(invoke('--resume').completed).toBe(1);
        expect(media.writeVideoId).not.toHaveBeenCalled();
        fs.chmodSync(file, 0o640);
        expect(invoke('--rollback').status).toBe('restored');
        expect(media.writeVideoId).not.toHaveBeenCalled();
        expect(existsSync(marker)).toBe(false);
        expect(text(file)).toBe(id);
    });
    it.each([1, 2])('rejects different bytes with the same ID, size and mtime at pending step %d', (step) => {
        fs.utimesSync(file, 100, 100);
        jest.mocked(media.writeVideoId).mockImplementation((_, output, id) => writeFileSync(output, id + 'a', { flag: 'wx' }));
        jest.mocked(media.readVideoId).mockImplementation((path) => (text(path) === 'legacy' ? undefined : text(path).slice(0, 36)));
        if (step === 1) interrupt(1);
        else interruptBeforeFolderMove();
        const record = text(progress());
        const edited = basename(target()) + 'b';
        const before = statSync(file, { bigint: true });
        writeFileSync(file, edited);
        fs.utimesSync(file, 100, 100);
        expect(statSync(file, { bigint: true })).toMatchObject({ ino: before.ino, size: before.size, mtimeNs: before.mtimeNs });
        expect(() => invoke('--resume')).toThrow('contents differ');
        expect(text(progress())).toBe(record);
        expect(text(file)).toBe(edited);
        expect(text(join(legacy, 'converted.mp4'))).toBe('obsolete');
        expect(existsSync(marker)).toBe(true);
    });
    it.each(['backup', 'metadata', 'mtime', 'inode'])('keeps strict %s checks when the video ctime changes', (kind) => {
        interruptBeforeFolderMove();
        const record = text(progress());
        fs.chmodSync(file, 0o600);
        if (kind === 'backup') fs.chmodSync(join(backup, basename(target()), 'original.mp4'), 0o400);
        if (kind === 'metadata') fs.chmodSync(join(legacy, 'snapshot.jpg'), 0o400);
        if (kind === 'mtime') fs.utimesSync(file, 50, 50);
        if (kind === 'inode') {
            renameSync(file, join(area, 'previous.mp4'));
            copyFileSync(join(area, 'previous.mp4'), file);
        }
        expect(() => invoke('--resume')).toThrow(kind === 'backup' ? 'Backup changed' : 'Video or managed files changed');
        expect(media.writeVideoId).toHaveBeenCalledTimes(1);
        expect(text(progress())).toBe(record);
        expect(existsSync(marker)).toBe(true);
    });
    it('keeps a failed reconstruction resumable without treating it as a hold', () => {
        interruptBeforeFolderMove();
        const record = text(progress());
        fs.chmodSync(file, 0o600);
        jest.mocked(media.writeVideoId).mockImplementationOnce(() => {
            throw new media.UnsupportedRemuxError('cannot recreate');
        });
        expect(() => invoke('--resume')).toThrow('cannot recreate');
        expect(text(progress())).toBe(record);
        expect(existsSync(marker)).toBe(true);
        expect(invoke('--resume').completed).toBe(1);
    });
    it('checks the latest ctime when it changes again during reconstruction before publishing meta.json', () => {
        const write = atomic.writeJson;
        let changed = false;
        jest.spyOn(atomic, 'writeJson').mockImplementation((path, value) => {
            write(path, value);
            if (changed || basename(path) !== 'progress.json' || data(path).next?.step !== 4) return;
            changed = true;
            fs.chmodSync(file, 0o600);
            jest.mocked(media.writeVideoId).mockImplementationOnce((_, output, id) => {
                writeFileSync(output, id, { flag: 'wx' });
                fs.chmodSync(file, 0o640);
            });
        });
        expect(invoke('--apply').completed).toBe(1);
        expect(changed).toBe(true);
        expect(media.writeVideoId).toHaveBeenCalledTimes(2);
        expect(data(progress()).state.source.changed).toBe(String(statSync(file, { bigint: true }).ctimeNs));
        expect(data(join(target(), 'meta.json')).vcodec).toBe('new');
        expect(existsSync(marker)).toBe(false);
    });
    it.each(['content', 'metadata', 'backup', 'inode'])('rejects a concurrent %s change while reconstructing from backup', (kind) => {
        fs.utimesSync(file, 100, 100);
        interruptBeforeFolderMove();
        const record = text(progress());
        fs.chmodSync(file, 0o600);
        jest.mocked(media.writeVideoId).mockImplementationOnce((_, output, id) => {
            writeFileSync(output, id, { flag: 'wx' });
            if (kind === 'content') {
                writeFileSync(file, 'x'.repeat(id.length));
                fs.utimesSync(file, 100, 100);
            }
            if (kind === 'metadata') fs.chmodSync(join(legacy, 'snapshot.jpg'), 0o400);
            if (kind === 'backup') fs.chmodSync(join(backup, id, 'original.mp4'), 0o400);
            if (kind === 'inode') {
                renameSync(file, join(area, 'old.mp4'));
                copyFileSync(output, file);
                fs.utimesSync(file, 100, 100);
            }
        });
        expect(() => invoke('--resume')).toThrow(kind === 'content' ? 'contents differ' : 'changed');
        expect(text(progress())).toBe(record);
        expect(existsSync(marker)).toBe(true);
    });
    it.each(['once', 'continuously', 'content'])('rechecks the bytes if the video changes %s during comparison', (kind) => {
        fs.utimesSync(file, 100, 100);
        interruptBeforeFolderMove();
        const record = text(progress());
        fs.chmodSync(file, 0o600);
        const compare = files.compare;
        let checks = 0;
        jest.spyOn(files, 'compare').mockImplementation((current, expected) => {
            compare(current, expected);
            if (current !== file) return;
            checks++;
            if (kind === 'content') {
                writeFileSync(file, 'x'.repeat(36));
                fs.utimesSync(file, 100, 100);
            } else if (checks === 1 || kind === 'continuously') fs.chmodSync(file, checks % 2 ? 0o640 : 0o600);
        });
        if (kind === 'once') {
            expect(invoke('--resume').completed).toBe(1);
            expect(checks).toBe(2);
            expect(data(progress()).state.source.changed).toBe(String(statSync(file, { bigint: true }).ctimeNs));
        } else {
            expect(() => invoke('--resume')).toThrow(kind === 'content' ? 'contents differ' : 'ctime');
            expect(text(progress())).toBe(record);
            expect(existsSync(marker)).toBe(true);
        }
        expect(media.writeVideoId).toHaveBeenCalledTimes(2);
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
    it('refuses a same-size edit during backup even if the new backup contains the edit', () => {
        fs.utimesSync(file, 100, 100);
        const copy = copyFileSync;
        jest.spyOn(fs, 'copyFileSync').mockImplementation((from, to, flags) => {
            if (from === file) {
                writeFileSync(file, 'edited');
                fs.utimesSync(file, 100, 100);
            }
            copy(from, to, flags);
        });
        expect(() => invoke('--apply')).toThrow('changed while backing up');
        expect(text(file)).toBe('edited');
        expect(existsSync(progress())).toBe(false);
        expect(media.writeVideoId).not.toHaveBeenCalled();
        expect(existsSync(marker)).toBe(true);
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
        fs.chmodSync(file, 0o600);
        for (const name of readdirSync(target())) fs.chmodSync(join(target(), name), 0o600);
        invoke('--rollback');
        expect(text(file)).toBe('legacy');
        expect(data(join(legacy, 'properties.json')).mp4).toBe('queued');
        expect(existsSync(marker)).toBe(false);
    });
    describe('rollback after attribute changes', () => {
        // Use an exact, restorable mtime even on nanosecond filesystems.
        beforeEach(() => {
            fs.utimesSync(file, 100, 100);
            fs.utimesSync(join(legacy, 'snapshot.jpg'), 100, 100);
            const write = writeFileSync;
            jest.spyOn(fs, 'writeFileSync').mockImplementation((path, value, options) => {
                write(path, value, options);
                if (typeof path === 'string' && ['meta.json', 'properties.json'].includes(basename(path))) fs.utimesSync(path, 100, 100);
            });
        });
        const edit = (path: string) => {
            const before = statSync(path, { bigint: true });
            const bytes = readFileSync(path);
            bytes[bytes.length - 1] ^= 1;
            writeFileSync(path, bytes);
            fs.utimesSync(path, 100, 100);
            expect(statSync(path, { bigint: true })).toMatchObject({ ino: before.ino, size: before.size, mtimeNs: before.mtimeNs });
            return bytes;
        };
        it('checks the video and generated JSON with the configured tools in preflight and before restoration', () => {
            invoke('--apply');
            fs.chmodSync(file, 0o600);
            for (const name of readdirSync(target())) fs.chmodSync(join(target(), name), 0o640);
            jest.clearAllMocks();
            expect(invoke('--rollback', '--ffmpeg', 'test-ffmpeg').status).toBe('restored');
            expect(media.writeVideoId).toHaveBeenCalledTimes(2);
            for (const call of jest.mocked(media.writeVideoId).mock.calls) expect(call[3]).toBe('test-ffmpeg');
            expect(media.probeVideoMeta).toHaveBeenCalledTimes(2);
            for (const call of jest.mocked(media.probeVideoMeta).mock.calls) expect(call).toEqual([file, 'test-ffmpeg']);
            expect(text(file)).toBe('legacy');
            expect(data(join(legacy, 'properties.json'))).toEqual({ ...details, mp4: 'queued' });
            expect(text(join(legacy, 'converted.mp4'))).toBe('obsolete');
            expect(existsSync(marker)).toBe(false);
        });
        it('uses the original bytes of untouched JSON and verifies new metadata without a legacy copy', () => {
            const original = JSON.stringify(details, null, 2) + '\n';
            writeFileSync(join(legacy, 'properties.json'), original);
            unlinkSync(join(legacy, 'meta.json'));
            invoke('--apply');
            fs.chmodSync(join(target(), 'properties.json'), 0o600);
            fs.chmodSync(join(target(), 'meta.json'), 0o640);
            expect(invoke('--rollback').status).toBe('restored');
            expect(text(join(legacy, 'properties.json'))).toBe(original);
            expect(existsSync(join(legacy, 'meta.json'))).toBe(false);
        });
        it('protects a later rating edit without committing verified times or restoring other entries', () => {
            const other = join(root, 'other.mp4');
            writeFileSync(other, 'legacy');
            const folder = parsePath(other).metaDir;
            mkdirSync(folder);
            writeFileSync(join(folder, 'properties.json'), '{"stars":4}');
            expect(invoke('--apply').completed).toBe(2);
            const log = text(progress());
            fs.chmodSync(file, 0o600);
            const rating = join(root, '.home-tube', text(other), 'properties.json');
            writeFileSync(rating, '{"stars":5}');
            expect(() => invoke('--rollback')).toThrow('contents differ');
            expect(text(progress())).toBe(log);
            expect(existsSync(marker)).toBe(false);
            expect(text(file)).toBe(basename(target()));
            expect(data(rating).stars).toBe(5);
        });
        it('rechecks edits made after preflight before restoring the first file', () => {
            invoke('--apply');
            const snap = join(target(), 'snapshot.jpg');
            fs.chmodSync(snap, 0o600);
            const write = atomic.writeJson;
            jest.spyOn(atomic, 'writeJson').mockImplementation((path, value) => {
                write(path, value);
                if (path === marker) edit(snap);
            });
            expect(() => invoke('--rollback')).toThrow('contents differ');
            expect(existsSync(marker)).toBe(true);
            expect(data(progress()).state.step).toBe(5);
            expect(text(file)).toBe(basename(target()));
            expect(text(snap)).not.toBe('chosen');
        });
        it.each(['video', 'meta.json', 'properties.json', 'snapshot.jpg'])('rejects same-size, same-mtime %s edits before creating a marker', (name) => {
            invoke('--apply');
            const log = text(progress());
            const path = name === 'video' ? file : join(target(), name);
            const bytes = edit(path);
            expect(() => invoke('--rollback')).toThrow('contents differ');
            expect(readFileSync(path)).toEqual(bytes);
            expect(text(progress())).toBe(log);
            expect(data(join(backup, 'plan.json')).status).toBe('complete');
            expect(existsSync(marker)).toBe(false);
        });
        it.each(['backup', 'mtime', 'inode', 'extra', 'missing ctime'])('rejects a %s change alongside a live ctime change', (kind) => {
            invoke('--apply');
            fs.chmodSync(file, 0o600);
            const snap = join(target(), 'snapshot.jpg');
            if (kind === 'backup') fs.chmodSync(join(backup, basename(target()), 'metadata', 'snapshot.jpg'), 0o400);
            if (kind === 'mtime') fs.utimesSync(snap, 200, 200);
            if (kind === 'inode') {
                renameSync(snap, join(area, 'old.jpg'));
                copyFileSync(join(area, 'old.jpg'), snap);
                fs.utimesSync(snap, 100, 100);
            }
            if (kind === 'extra') writeFileSync(join(target(), 'new.jpg'), 'chosen');
            if (kind === 'missing ctime') {
                const j = data(progress());
                delete j.state.folder.files['meta.json'].changed;
                writeFileSync(progress(), JSON.stringify(j));
            }
            expect(() => invoke('--rollback')).toThrow('changed');
            expect(existsSync(marker)).toBe(false);
            expect(text(file)).toBe(basename(target()));
        });
        it('checks the bytes of a published file with no recorded ctime after a crash', () => {
            interrupt(4);
            const meta = join(target(), 'meta.json');
            expect(data(progress()).next.folder.files['meta.json'].changed).toBeUndefined();
            const edited = edit(meta);
            expect(() => invoke('--rollback')).toThrow('contents differ');
            expect(readFileSync(meta)).toEqual(edited);
            expect(existsSync(marker)).toBe(true);
        });
        it.each(['once', 'continuously', 'edit'])('rechecks all affected files when a managed file changes during comparison (%s)', (kind) => {
            invoke('--apply');
            const snap = join(target(), 'snapshot.jpg');
            fs.chmodSync(snap, 0o600);
            const compare = files.compare;
            let checks = 0;
            jest.spyOn(files, 'compare').mockImplementation((path, expected) => {
                compare(path, expected);
                if (path !== snap) return;
                checks++;
                if (kind === 'edit') edit(join(target(), 'meta.json'));
                else if (checks === 1 || kind === 'continuously') fs.chmodSync(snap, checks % 2 ? 0o640 : 0o600);
            });
            if (kind === 'once') {
                expect(invoke('--rollback').status).toBe('restored');
                expect(checks).toBe(3);
            } else {
                expect(() => invoke('--rollback')).toThrow(kind === 'edit' ? 'contents differ' : 'ctime');
                expect(existsSync(marker)).toBe(false);
                expect(checks).toBe(kind === 'edit' ? 1 : 3);
            }
        });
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
        fs.chmodSync(join(original, 'properties.json'), 0o600);
        fs.chmodSync(join(original, 'meta.json'), 0o640);
        fs.chmodSync(join(target(), 'meta.json'), 0o640);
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
