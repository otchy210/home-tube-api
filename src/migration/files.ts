import { randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    copyFileSync,
    fsyncSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readSync,
    readdirSync,
    realpathSync,
    renameSync,
    statfsSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const exists = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
export const inside = (root: string, path: string) => {
    const part = relative(root, path);
    return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
};

export function ensure(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
}

export const folderId = (path: string) => {
    const st = lstatSync(path, { bigint: true });
    ensure(st.isDirectory(), 'Expected a directory, not a link: ' + path);
    return st.dev + ':' + st.ino;
};

export const rootPath = (path: string) => {
    folderId(resolve(path));
    const root = realpathSync.native(path);
    ensure(![root, resolve(path)].some((p) => p.toLowerCase().split(sep).includes('.home-tube')), 'Do not select a managed folder');
    return root;
};

export const regular = (path: string, staged = false) => {
    const st = lstatSync(path, { bigint: true });
    ensure(st.isFile() && st.nlink === 1n, 'Expected a regular file without hard links: ' + path);
    // A rename changes ctime. Capture it immediately after publishing staged files.
    return { token: [st.dev, st.ino, st.size, st.mtimeNs].join(':'), bytes: Number(st.size), ...(!staged && { changed: String(st.ctimeNs) }) };
};

export const readJson = (path: string) => {
    regular(path);
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    ensure(value && typeof value === 'object' && !Array.isArray(value), 'Expected a JSON object: ' + path);
    return value as Record<string, unknown>;
};

export const properties = (path: string) => {
    const value = readJson(path);
    const { stars, tags } = value;
    ensure(stars == null || (typeof stars === 'number' && Number.isInteger(stars) && stars >= 1 && stars <= 5), 'Invalid stars');
    ensure(tags == null || (Array.isArray(tags) && tags.every((tag) => typeof tag === 'string')), 'Invalid tags');
    return value;
};

const managedNames = new Set(['meta.json', 'properties.json', 'converted.mp4', 'snapshot.jpg']);

export const snapshot = (path: string) => {
    const id = folderId(path);
    const files = Object.fromEntries(
        readdirSync(path)
            .sort()
            .map((name) => {
                ensure(name === name.toLowerCase() || !managedNames.has(name.toLowerCase()), 'Ambiguous managed filename: ' + name);
                return [name, regular(join(path, name))];
            })
    );
    return { id, files };
};

export type Directory = ReturnType<typeof snapshot>;
export type FileState = ReturnType<typeof regular>;
export const metadataBytes = (folder?: Directory) => (folder ? Object.values(folder.files).reduce((total, file) => total + file.bytes, 0) : 0);

export const requireSpace = (path: string, bytes: number) => {
    const { bavail, bsize } = statfsSync(path);
    ensure(bavail * bsize >= bytes, 'Insufficient free space: ' + path);
};

// Verify copies in bounded memory without using media hashes as identifiers.
export const compare = (a: string, b: string) => {
    ensure(regular(a).bytes === regular(b).bytes, 'File size mismatch: ' + a);
    const first = openSync(a, 'r');
    try {
        const second = openSync(b, 'r');
        try {
            const left = Buffer.allocUnsafe(1024 * 1024);
            const right = Buffer.allocUnsafe(left.length);
            let n;
            do {
                n = readSync(first, left);
                ensure(readSync(second, right) === n && left.subarray(0, n).equals(right.subarray(0, n)), 'File contents differ: ' + a);
            } while (n);
        } finally {
            closeSync(second);
        }
    } finally {
        closeSync(first);
    }
};

export const syncFile = (path: string) => {
    const fd = openSync(path, 'r');
    try {
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
};

// A partial backup is never mistaken for a complete file on resume.
export const backupFile = (source: string, target: string) => {
    if (!exists(target)) {
        // A crash must not leave a partial file inside the metadata snapshot.
        const temp = join(dirname(dirname(target)), randomUUID() + '.part');
        copyFileSync(source, temp, constants.COPYFILE_EXCL);
        syncFile(temp);
        compare(source, temp);
        ensure(!exists(target), 'Backup already exists: ' + target);
        renameSync(temp, target);
    } else compare(source, target);
};

export const directory = (path: string) => {
    if (!exists(path)) mkdirSync(path, { mode: 0o700 });
    folderId(path);
};
