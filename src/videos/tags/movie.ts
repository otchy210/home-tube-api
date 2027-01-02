import { createWriteStream, openAsBlob } from 'node:fs';
import { extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Mp4Item } from '@dantheman827/taglib-ts/mp4/mp4Tag.js';
import { updateBlob } from 'music-metadata';

const key = 'home_tube_video_id';
const freeform = '----:org.hometube:' + key;
const limit = 64 * 1024 * 1024;
const atomLimit = 100000;

export class UnsupportedMovieError extends Error {}

function check(ok: unknown, message: string): asserts ok {
    if (!ok) throw new UnsupportedMovieError(message);
}

function malformed(detail: string): never {
    throw new UnsupportedMovieError('Unsupported or malformed movie metadata: ' + detail);
}

// Four-byte codes can be binary. Keep diagnostics printable and omit tag values.
const codeLabel = (code: string) => (/^[ -~]{4}$/.test(code) ? code : '0x' + Buffer.from(code, 'latin1').toString('hex'));

function checkMovieSize(bytes: number, stage: string) {
    if (bytes <= 0) malformed(`${stage} moov has invalid size ${bytes} bytes`);
    if (bytes > limit) malformed(`${stage} moov size ${bytes} bytes exceeds the ${limit / (1024 * 1024)} MiB limit`);
}

function checkHeader(atom: Buffer, path: string, minimum = 16) {
    if (atom.length < minimum) malformed(`${path} needs at least ${minimum} bytes, found ${atom.length}`);
    const flags = atom.readUInt32BE(8);
    if (flags !== 0) malformed(`${path} expected version/flags 0, found 0x${flags.toString(16).padStart(8, '0')}`);
}

const number = (value: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(value);
    return b;
};
const box = (type: string | number, ...parts: Buffer[]) =>
    Buffer.concat([
        number(8 + parts.reduce((sum, part) => sum + part.length, 0)),
        typeof type === 'string' ? Buffer.from(type, 'latin1') : number(type),
        ...parts,
    ]);
const typeOf = (b: Buffer) => b.toString('latin1', 4, 8);
const read = async (file: Blob, start: number, end: number) => Buffer.from(await file.slice(start, end).arrayBuffer());

// All inner atoms are views into the original moov. Never deserialize and
// re-encode unrelated tags, including artwork and vendor-specific atoms.
function children(parent: Buffer, start = 8) {
    const list: Buffer[] = [];
    while (start < parent.length) {
        const remaining = parent.length - start;
        if (remaining < 8) malformed(`${codeLabel(typeOf(parent))} has a truncated child header at offset ${start} (${remaining} of 8 bytes)`);
        if (list.length >= atomLimit) malformed(`${codeLabel(typeOf(parent))} exceeds the limit of ${atomLimit} child atoms`);
        let size = parent.readUInt32BE(start);
        // Some QuickTime writers end meta with a zero-sized copyright
        // field. It is safe to retain that opaque suffix after an existing
        // item list. Never append an atom beyond it or change its size.
        if (!size && typeOf(parent) === 'meta' && parent[start + 4] === 0xa9 && list.some((item) => typeOf(item) === 'ilst')) {
            size = remaining;
        }
        if (size < 8 || size > remaining) {
            const child = codeLabel(parent.toString('latin1', start + 4, start + 8));
            malformed(`${codeLabel(typeOf(parent))}/${child} at offset ${start} has size ${size} (minimum 8, ${remaining} bytes remaining)`);
        }
        list.push(parent.subarray(start, start + size));
        start += size;
    }
    return list;
}

function one(list: Buffer[], type: string) {
    const matches = list.filter((item) => typeOf(item) === type);
    check(matches.length <= 1, 'Ambiguous movie atom: ' + type);
    return matches.at(0);
}

function replace(parent: Buffer, child: Buffer | undefined, value: Buffer) {
    const start = child ? child.byteOffset - parent.byteOffset : parent.length;
    return box(typeOf(parent), parent.subarray(8, start), value, parent.subarray(start + (child?.length ?? 0)));
}

type Range = { start: number; end: number };

async function layout(file: Blob) {
    let movie: Range | undefined;
    const media: Range[] = [];
    let count = 0;
    for (let start = 0; start < file.size;) {
        const header = await read(file, start, start + 16);
        if (header.length < 8) malformed(`truncated top-level atom header at byte ${start} (${header.length} of 8 bytes)`);
        if (++count > atomLimit) malformed(`more than ${atomLimit} top-level atoms at byte ${start}`);
        const type = typeOf(header);
        const short = header.readUInt32BE();
        if (short === 1 && header.length !== 16) malformed(`${codeLabel(type)} at byte ${start} has a truncated 64-bit size`);
        const length = short === 1 ? Number(header.readBigUInt64BE(8)) : short || file.size - start;
        const end = start + length;
        const body = start + (short === 1 ? 16 : 8);
        if (!Number.isSafeInteger(end) || body > end || end > file.size) {
            malformed(`${codeLabel(type)} at byte ${start} has invalid size ${length} (minimum ${body - start}, ${file.size - start} bytes remaining)`);
        }
        if (type === 'moov') {
            if (movie) malformed(`duplicate moov atoms at bytes ${movie.start} and ${start}`);
            if (short !== length) malformed(`moov at byte ${start} requires an explicit 32-bit size, found ${short === 1 ? 'extended size' : 'size 0'}`);
            checkMovieSize(length, 'original');
            movie = { start, end };
        } else if (type === 'mdat') media.push({ start: body, end });
        else check(['ftyp', 'wide', 'free', 'skip', 'uuid'].includes(type), 'Unsupported top-level movie atom: ' + codeLabel(type));
        start = end;
    }
    if (!movie) malformed('missing moov atom');
    if (media.length !== 1) malformed(`expected one mdat atom, found ${media.length}`);
    return { movie, media: media[0] };
}

// Check and shift only offsets into this file's mdat. The sample tables,
// timing, track descriptors and every other byte must survive unchanged.
function adjustOffsets(moov: Buffer, media: Range, shift: number) {
    let offsets = 0;
    function visit(parent: Buffer, path: string[]) {
        for (const item of children(parent)) {
            const type = typeOf(item);
            check(!['cmov', 'mvex', 'saio', 'iloc', 'meco'].includes(type), 'Unsupported movie offset structure: ' + type);
            // A QuickTime meta can also live directly in moov or trak, and
            // can omit the FullBox version. Never move data it may reference.
            if (shift && type === 'udta') {
                if (typeOf(parent) === 'udta') malformed('nested udta/udta is unsupported when moving media data');
                visit(item, []);
            }
            if (shift && type === 'meta') {
                if (item.length < 12) malformed(`${typeOf(parent)}/meta needs at least 12 bytes, found ${item.length}`);
                const fields = children(item, item.readUInt32BE(8) === 0 ? 12 : 8);
                const unsupported = fields.find((field) => !['hdlr', 'keys', 'ilst', 'free'].includes(typeOf(field)));
                if (unsupported) malformed(`unsupported ${typeOf(parent)}/meta/${codeLabel(typeOf(unsupported))} when moving media data`);
            }
            if (type === 'dinf') {
                const refs = one(children(item), 'dref');
                if (!refs) malformed('dinf is missing dref');
                checkHeader(refs, 'dinf/dref');
                const entries = children(refs, 16);
                const declared = refs.readUInt32BE(12);
                if (entries.length !== declared) malformed(`dinf/dref declares ${declared} entries, found ${entries.length}`);
                for (const entry of entries) {
                    check(['url ', 'alis'].includes(typeOf(entry)) && entry.length === 12 && entry.readUInt32BE(8) === 1, 'External movie media reference');
                }
            }
            if (type === path[0]) visit(item, path.slice(1));
            if (type !== 'stco' && type !== 'co64') continue;
            if (typeOf(parent) !== 'stbl') malformed(`expected ${type} under stbl, found it under ${typeOf(parent)}`);
            checkHeader(item, 'stbl/' + type);
            const width = type === 'stco' ? 4 : 8;
            const count = item.readUInt32BE(12);
            if (count * width !== item.length - 16) {
                malformed(`stbl/${type} declares ${count} entries (${count * width} bytes), found ${item.length - 16} bytes`);
            }
            offsets += count;
            for (let pos = 16; pos < item.length; pos += width) {
                const old = width === 4 ? item.readUInt32BE(pos) : Number(item.readBigUInt64BE(pos));
                check(old >= media.start && old < media.end, 'Movie chunk points outside media data');
                const next = old + shift;
                check(Number.isSafeInteger(next) && (width === 8 || next <= 0xffffffff), 'Movie chunk offset requires a wider table');
                if (width === 4) item.writeUInt32BE(next, pos);
                else item.writeBigUInt64BE(BigInt(next), pos);
            }
        }
    }
    visit(moov, ['trak', 'mdia', 'minf', 'stbl']);
    check(offsets, 'Missing movie chunk offsets');
}

function metadata(moov: Buffer) {
    const udta = one(children(moov), 'udta');
    const meta = udta && one(children(udta), 'meta');
    if (meta) checkHeader(meta, 'moov/udta/meta', 12);
    const fields = meta ? children(meta, 12) : [];
    const keys = one(fields, 'keys');
    const list = one(fields, 'ilst');
    if (meta) {
        const handler = one(fields, 'hdlr');
        if (!handler) malformed('moov/udta/meta is missing hdlr');
        if (handler.length < 20) malformed(`moov/udta/meta/hdlr needs at least 20 bytes, found ${handler.length}`);
        const actual = handler.toString('latin1', 16, 20);
        if (actual !== (keys ? 'mdta' : 'mdir')) {
            malformed(`moov/udta/meta/hdlr expected ${keys ? 'mdta with keys' : 'mdir without keys'}, found ${codeLabel(actual)}`);
        }
        if (one(fields, 'iloc')) malformed('unsupported moov/udta/meta/iloc reference');
        if (one(fields, 'saio')) malformed('unsupported moov/udta/meta/saio reference');
    }
    return { udta, meta, keys, list };
}

function idItem(list?: Buffer) {
    const matches = list
        ? children(list).filter((item) => {
              if (typeOf(item) !== '----') return false;
              const name = one(children(item), 'name');
              return name?.toString('utf8', 12).toLowerCase() === key;
          })
        : [];
    check(matches.length <= 1, 'Ambiguous HomeTube movie tags');
    return matches[0];
}

function value(item: Buffer, id: string) {
    const data = one(children(item), 'data');
    check(data && data.length === 16 + id.length && data.readUInt32BE(8) === 1 && data.toString('utf8', 16) === id, 'Unexpected movie tag value');
    return data;
}

// FFmpeg's use_metadata_tags stores numerical item indices in ilst. Extend
// its key table without renumbering existing entries or changing their bytes.
function editMetadata(moov: Buffer, tag: Buffer, id: string, previous?: string) {
    const { udta, meta, keys, list } = metadata(moov);
    const data = value(tag, id);
    const reissue = (old: Buffer, prior: string) => {
        const field = value(old, prior);
        return replace(old, field, Buffer.concat([field.subarray(0, 16), data.subarray(16)]));
    };
    let updated: Buffer;
    if (keys) {
        if (!meta || !list) malformed('moov/udta/meta has keys but is missing ilst');
        checkHeader(keys, 'moov/udta/meta/keys');
        const names = children(keys, 16);
        const declared = keys.readUInt32BE(12);
        if (names.length !== declared) malformed(`moov/udta/meta/keys declares ${declared} entries, found ${names.length}`);
        if (idItem(list)) malformed('moov/udta/meta/ilst mixes a freeform HomeTube ID with indexed keys');
        const found = names.filter((name) => typeOf(name) === 'mdta' && name.toString('utf8', 8).toLowerCase() === key);
        check(found.length === (previous ? 1 : 0), 'Ambiguous HomeTube movie keys');
        const index = previous ? names.indexOf(found[0]) + 1 : names.length + 1;
        const matching = children(list).filter((item) => item.readUInt32BE(4) === index);
        if (matching.length !== found.length) {
            malformed(`moov/udta/meta/ilst expected ${found.length} items for key index ${index}, found ${matching.length}`);
        }
        if (previous) {
            const old = matching[0];
            updated = replace(meta, list, replace(list, old, reissue(old, previous)));
        } else {
            const nextKeys = box('keys', number(0), number(index), keys.subarray(16), box('mdta', Buffer.from(key)));
            const added = replace(meta, list, replace(list, undefined, box(index, data)));
            updated = replace(added, one(children(added, 12), 'keys'), nextKeys);
        }
    } else {
        const old = idItem(list);
        check(!!old === !!previous, 'Cannot uniquely identify the previous movie tag');
        const next = old && previous ? reissue(old, previous) : tag;
        const items = list ? replace(list, old, next) : box('ilst', next);
        const handler = box('hdlr', Buffer.alloc(8), Buffer.from('mdir'), Buffer.alloc(13));
        updated = meta ? replace(meta, list, items) : box('meta', number(0), handler, items);
    }
    return replace(moov, udta, udta ? replace(udta, meta, updated) : box('udta', updated));
}

export async function writeMovie(input: string, output: string, id: string, previous?: string) {
    const source = await openAsBlob(input);
    const { movie, media } = await layout(source);
    const original = await read(source, movie.start, movie.end);
    const { keys, meta } = metadata(original);
    let tag: Buffer;
    let proposed: Buffer<ArrayBuffer> | undefined;
    if (extname(input).toLowerCase() === '.mov') {
        // Rendering only our new item avoids normalizing the original QuickTime
        // tags, including the separate movie-level meta and the cover picture.
        tag = Buffer.from(Mp4Item.fromStringList([id]).render(freeform).data);
    } else {
        // music-metadata writes iTunes tags. For indexed metadata give it an
        // opaque view of the old atom and transplant only the new data value.
        let view = source;
        if (keys && meta) {
            const at = movie.start + meta.byteOffset - original.byteOffset + 4;
            view = new Blob([source.slice(0, at), 'free', source.slice(at + 4)]);
        }
        const result = await updateBlob(view, { native: { [freeform]: id } });
        const end = movie.end + result.size - source.size;
        checkMovieSize(end - movie.start, 'MP4 editor output');
        const candidate = await read(result, movie.start, end);
        const item = idItem(metadata(candidate).list);
        check(item, 'MP4 tag was not written');
        tag = item;
        if (!keys) proposed = candidate;
    }
    const expected = editMetadata(original, tag, id, previous);
    checkMovieSize(expected.length, 'updated');
    adjustOffsets(expected, media, movie.end <= media.start ? expected.length - original.length : 0);
    check(!proposed || proposed.equals(expected), 'MP4 editor changed unrelated movie data');
    // Only the checked movie atom can change. Copy all remaining bytes,
    // including mdat, directly from the source without buffering the movie.
    const result = new Blob([source.slice(0, movie.start), proposed ?? expected, source.slice(movie.end)]);
    await pipeline(result.stream(), createWriteStream(output, { flags: 'wx', mode: 0o600 }));

    // Check what actually reached disk, including opaque boxes and bytes
    // outside the packets exposed by ffprobe. Keep memory independent of mdat.
    const staged = await openAsBlob(output);
    if (staged.size !== result.size) throw new Error('Incomplete movie write');
    const chunk = 1024 * 1024;
    for (let start = 0; start < staged.size; start += chunk) {
        const saved = await read(staged, start, start + chunk);
        if (!saved.equals(await read(result, start, start + chunk))) throw new Error('Staged movie differs from the verified edit');
    }
}
