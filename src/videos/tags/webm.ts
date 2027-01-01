import { closeSync, fstatSync, openSync, readSync, writeSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { ByteVector } from '@dantheman827/taglib-ts/byteVector.js';
import {
    EbmlId,
    combineByteVectors,
    readChildElements,
    readElement,
    readElementData,
    readUintValue,
    renderEbmlElement,
    type EbmlElement,
} from '@dantheman827/taglib-ts/matroska/ebml/ebmlElement.js';
import { MatroskaFile, MatroskaWriteStyle } from '@dantheman827/taglib-ts/matroska/matroskaFile.js';
import { MatroskaTag, TargetTypeValue } from '@dantheman827/taglib-ts/matroska/matroskaTag.js';
import { ByteVectorStream } from '@dantheman827/taglib-ts/toolkit/byteVectorStream.js';
import { DeferredWriteStream } from '@dantheman827/taglib-ts/toolkit/deferredWriteStream.js';
import { Position } from '@dantheman827/taglib-ts/toolkit/types.js';
import type { IOStream } from '@dantheman827/taglib-ts/toolkit/ioStream.js';

const key = 'HOME_TUBE_VIDEO_ID';
const crc32 = 0xbf;
const limit = 16 * 1024 * 1024;
const start = (element: EbmlElement) => element.offset + element.headSize;
const end = (element: EbmlElement) => start(element) + element.dataSize;

export class UnsupportedWebmError extends Error {}

function unsupported(reason: string): never {
    throw new UnsupportedWebmError(`Cannot safely update WebM: ${reason}`);
}

// TagLib edits an overlay. Only the explicitly permitted metadata ranges below
// are copied back, so neither a media packet nor its cue can ever move.
function fileStream(fd: number): IOStream {
    const size = fstatSync(fd).size;
    let offset = 0;
    const reject = async () => unsupported('unexpected direct file edit');
    return {
        name: () => '',
        isOpen: () => true,
        readOnly: () => false,
        clear: async () => {},
        length: async () => size,
        tell: async () => offset,
        seek: async (value, from = Position.Beginning) => {
            offset = value + (from === Position.End ? size : from === Position.Current ? offset : 0);
        },
        readBlock: async (length) => {
            if (length > limit) unsupported('metadata is too large');
            const bytes = Buffer.alloc(Math.min(length, Math.max(0, size - offset)));
            let count = 0;
            while (count < bytes.length) {
                const n = readSync(fd, bytes, count, bytes.length - count, offset + count);
                if (!n) throw new Error('Incomplete WebM metadata read');
                count += n;
            }
            offset += count;
            return ByteVector.fromByteArray(bytes, false);
        },
        writeBlock: reject,
        insert: reject,
        removeBlock: reject,
        truncate: reject,
    };
}

async function children(stream: IOStream, parent: EbmlElement) {
    const items = await readChildElements(stream, start(parent), parent.dataSize);
    if (!items || items.reduce((n, item) => n + item.headSize + item.dataSize, 0) !== parent.dataSize) unsupported('incomplete EBML structure');
    return items;
}

function single(items: EbmlElement[], id: EbmlId) {
    const matches = items.filter((item) => item.id === id);
    if (matches.length > 1) unsupported(`duplicate ${EbmlId[id]}`);
    return matches.at(0);
}

async function layout(stream: IOStream) {
    const size = await stream.length();
    const roots = await children(stream, { id: 0, offset: 0, headSize: 0, dataSize: size });
    const header = single(roots, EbmlId.EBMLHeader);
    const segment = single(roots, EbmlId.Segment);
    const docType = header && single(await children(stream, header), EbmlId.DocType);
    if (!docType || (await readElementData(stream, docType)).toString() !== 'webm' || !segment || end(segment) !== size)
        unsupported('expected one WebM segment');
    const items = await children(stream, segment);
    if (items.some((item) => item.id === crc32)) unsupported('checksummed segment');
    const metadata = [EbmlId.Info, EbmlId.Tracks, EbmlId.Chapters, EbmlId.Attachments];
    if (items.some((item) => metadata.includes(item.id) && item.dataSize > limit)) unsupported('metadata is too large');
    const tags = single(items, EbmlId.Tags);
    const seek = single(items, EbmlId.SeekHead);
    const ranges = [[segment.offset + 4, start(segment)]];
    for (const item of [seek, tags]) {
        if (!item) continue;
        let until = end(item);
        for (let i = items.indexOf(item) + 1; items[i]?.id === EbmlId.VoidElement; i++) {
            if (end(items[i]) - item.offset > limit || (await readElementData(stream, items[i])).data.some(Boolean)) unsupported('unrecognized padding');
            until = end(items[i]);
        }
        if (until - item.offset > limit) unsupported('metadata is too large');
        ranges.push([item.offset, until]);
    }

    // A SeekHead rewrite may silently drop an entry or leave a stale offset
    // if its padding is insufficient. Resolve every reference, including Tags.
    const references = new Map<number, number>();
    if (seek) {
        for (const entry of await children(stream, seek)) {
            if (entry.id !== EbmlId.Seek) unsupported('unrecognized SeekHead data');
            const fields = await children(stream, entry);
            const target = single(fields, EbmlId.SeekID);
            const position = single(fields, EbmlId.SeekPosition);
            if (!target || !position || fields.length !== 2 || target.dataSize > 4 || position.dataSize > 8) unsupported('invalid Seek entry');
            const id = await readUintValue(stream, target);
            const offset = start(segment) + (await readUintValue(stream, position));
            if (references.has(id) || !items.some((item) => item.id === id && item.offset === offset)) unsupported('ambiguous or stale Seek entry');
            references.set(id, offset);
        }
        if (tags && !references.delete(EbmlId.Tags)) unsupported('unindexed Tags');
    }
    const fixed = items.filter(({ id }) => id !== EbmlId.Tags && id !== EbmlId.SeekHead && id !== EbmlId.VoidElement);
    return { size, ranges, tags, preserved: { fixed, references, seek: seek?.offset, data: start(segment) } };
}

async function render(stream: IOStream, tags: EbmlElement | undefined, id: string, previous?: string) {
    // Re-serializing the old SimpleTags would normalize unknown fields, nested
    // tags and track targets. Keep their exact bytes, even for 64-bit UIDs.
    let value: EbmlElement | undefined;
    const groups = tags ? await children(stream, tags) : [];
    if (groups.some((group) => group.id === crc32)) unsupported('checksummed Tags');
    for (const group of groups) {
        if (group.id !== EbmlId.Tag) continue;
        const fields = await children(stream, group);
        const targets = single(fields, EbmlId.Targets);
        if (targets && (await children(stream, targets)).some((item) => item.id !== EbmlId.TargetTypeValue)) continue;
        for (const simple of fields) {
            if (simple.id !== EbmlId.SimpleTag) continue;
            const parts = await children(stream, simple);
            const name = single(parts, EbmlId.TagName);
            if (!name || (await readElementData(stream, name)).toString().toUpperCase() !== key) continue;
            if (value || !previous || [...parts, ...fields].some((item) => item.id === crc32)) unsupported('ambiguous or checksummed video ID');
            value = single(parts, EbmlId.TagString);
            if (!value || (await readElementData(stream, value)).toString() !== previous) unsupported('unexpected video ID');
        }
    }
    if (previous) {
        if (!tags || !value || value.dataSize !== Buffer.byteLength(id)) unsupported('missing or invalid video ID');
        await stream.seek(tags.offset);
        const original = await stream.readBlock(tags.headSize + tags.dataSize);
        original.data.set(Buffer.from(id), start(value) - tags.offset);
        return original;
    }
    const addition = new MatroskaTag();
    addition.addSimpleTag({
        name: key,
        value: id,
        language: 'und',
        defaultLanguageFlag: true,
        targetTypeValue: TargetTypeValue.None,
        trackUid: 0,
        editionUid: 0,
        chapterUid: 0,
        attachmentUid: 0,
    });
    const encoded = new ByteVectorStream(addition.renderTags()!);
    const wrapper = await readElement(encoded);
    if (!wrapper || wrapper.id !== EbmlId.Tags) unsupported('unexpected UUID tag encoding');
    const data = tags ? await readElementData(stream, tags) : new ByteVector();
    return renderEbmlElement(EbmlId.Tags, combineByteVectors([data, await readElementData(encoded, wrapper)]));
}

export async function writeWebm(path: string, id: string, previous?: string): Promise<void> {
    const fd = openSync(path, 'r+');
    try {
        const file = fileStream(fd);
        const before = await layout(file);
        const expected = await render(file, before.tags, id, previous);
        const overlay = await DeferredWriteStream.open(file);
        const movie = await MatroskaFile.open(overlay, false);
        if (!movie.tag()) movie.setProperties(movie.properties());
        const tag = movie.tag();
        if (!tag || !movie.isValid) unsupported('invalid Matroska data');
        tag.renderTags = () => expected;
        if (!(await movie.save(MatroskaWriteStyle.AvoidInsert))) unsupported('tag write failed');
        const size = await overlay.length();
        if (size < before.size || size > before.size + expected.length) unsupported('unexpected file size change');
        // Without a SeekHead, ffprobe stops at the first Cluster and never
        // sees metadata that AvoidInsert relocated to the end of the file.
        if (size > before.size && before.preserved.seek === undefined && before.preserved.fixed.some((item) => item.id === EbmlId.Cluster)) {
            unsupported('missing SeekHead for appended Tags');
        }
        for (const [offset, until] of [...before.ranges, [before.size, size]]) {
            if (offset === until) continue;
            await overlay.seek(offset);
            const bytes = await overlay.readBlock(until - offset);
            if (bytes.length !== until - offset) throw new Error('Incomplete WebM metadata read');
            if (writeSync(fd, bytes.data, 0, bytes.length, offset) !== bytes.length) throw new Error('Incomplete WebM metadata write');
        }
        const saved = fileStream(fd);
        const after = await layout(saved);
        if (!after.tags || !isDeepStrictEqual(before.preserved, after.preserved)) unsupported('segment layout or index changed');
        await saved.seek(after.tags.offset);
        const stored = await saved.readBlock(after.tags.headSize + after.tags.dataSize);
        if (!Buffer.from(stored.data).equals(expected.data)) unsupported('existing tags changed');
    } finally {
        closeSync(fd);
    }
}
