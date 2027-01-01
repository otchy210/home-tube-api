import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, sep } from 'node:path';
import { probeVideoMeta, readVideoId, writeVideoId } from '../videos/VideoIdentity';
import { Directory, FileState, compare, ensure, exists, folderId, inside, properties, regular, requireSpace, snapshot } from './files';

export type ManagedCheck = { path: string; name: string; step: number; recorded: FileState; changed: string };

export function fileChange(actual: FileState, recorded: FileState) {
    const [dev, ino, , mtime] = actual.token.split(':');
    const original = recorded.token.split(':');
    const changes = [];
    if (dev !== original[0] || ino !== original[1]) changes.push('file replaced');
    if (actual.bytes !== recorded.bytes) changes.push('size changed');
    if (mtime !== original[3]) changes.push('mtime changed');
    return changes.join(', ') || 'file stamp changed';
}

// First match the entire directory, including every file identity and mtime.
// Defer accepting new ctimes until all affected contents have been verified.
export function managedConflict(dir: string, folder: Directory | undefined, step: number, checks: ManagedCheck[], undo: boolean, pending?: string) {
    if (!folder) return exists(dir) ? 'Unexpected managed directory: ' + dir : undefined;
    if (!exists(dir)) return 'Missing managed directory: ' + dir;
    const actual = snapshot(dir);
    if (actual.id !== folder.id) return 'Managed directory replaced: ' + dir;
    for (const name of Object.keys(folder.files)) if (!Object.hasOwn(actual.files, name)) return 'Missing managed file: ' + join(dir, name);
    for (const [name, file] of Object.entries(actual.files)) {
        if (!Object.hasOwn(folder.files, name)) return 'Unexpected managed file: ' + join(dir, name);
        const recorded = folder.files[name];
        if (file.token !== recorded.token || file.bytes !== recorded.bytes) return join(dir, name) + ': ' + fileChange(file, recorded);
        if (recorded.changed === file.changed) continue;
        const pendingRename = name === pending && recorded.changed === undefined;
        if (file.changed === undefined || (!pendingRename && (!undo || typeof recorded.changed !== 'string'))) return 'Unexpected ctime: ' + join(dir, name);
        checks.push({ path: join(dir, name), name, step, recorded, changed: file.changed });
    }
}

// A file without the legacy flag is never reserialized, even if its original
// spacing or key order differs from JSON.stringify's output.
export function migratedProperties(copy: string) {
    const props = properties(copy);
    if (!Object.hasOwn(props, 'mp4')) return;
    delete props.mp4;
    return props;
}

export function compareManaged(check: ManagedCheck, savedData: string, video: string, ffmpeg?: string) {
    const { path, name, step } = check;
    const copy = join(savedData, name);
    // Steps 3 and 4 publish the new JSON. Earlier steps, including files
    // already restored in reverse order, must match the original verbatim.
    let generated;
    if (step >= 4 && name === 'meta.json') generated = probeVideoMeta(video, ffmpeg);
    if (step >= 3 && name === 'properties.json') generated = migratedProperties(copy);
    if (generated === undefined) return compare(path, copy);
    ensure(readFileSync(path).equals(Buffer.from(JSON.stringify(generated))), 'File contents differ: ' + path);
}

// Never publish a verification copy or put one in a library or its backup.
export function withTaggedCopy<T>(source: string, id: string, ffmpeg: string | undefined, excluded: string[], check: (file: string) => T, legacy = false): T {
    const base = realpathSync.native(tmpdir());
    ensure(
        !excluded.some((root) => inside(root, base)) && !base.toLowerCase().split(sep).includes('.home-tube'),
        'Choose a temporary directory outside the watched folders and backup'
    );
    requireSpace(base, regular(source).bytes);
    const dir = mkdtempSync(join(base, 'home-tube-verify-'));
    const owner = folderId(dir);
    try {
        const output = join(dir, 'video' + extname(source));
        writeVideoId(source, output, id, ffmpeg, legacy);
        return check(output);
    } finally {
        if (exists(dir) && folderId(dir) === owner) rmSync(dir, { recursive: true, force: true });
    }
}

// Exercise the same editor twice so recovery can reproduce a published file.
export function previewTagging(source: string, id: string, ffmpeg: string | undefined, excluded: string[]): string | undefined {
    return withTaggedCopy(source, id, ffmpeg, excluded, (file) => {
        const published = file + '.published' + extname(file);
        renameSync(file, published);
        const before = regular(published);
        ensure(readVideoId(published, ffmpeg) === id, 'Unexpected video UUID in preview');
        try {
            withTaggedCopy(source, id, ffmpeg, excluded, (expected) => compare(published, expected));
        } catch (error) {
            return 'Cannot confirm byte-for-byte recovery if ctime changes: ' + (error instanceof Error ? error.message : String(error));
        }
        const after = regular(published);
        ensure(before.token === after.token, 'Trial video changed during preview');
        if (before.changed !== after.changed) return 'Trial video ctime changed after replacement. Pause other writers before applying.';
    });
}
