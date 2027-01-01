import { execFileSync } from 'node:child_process';
import fs, { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EbmlId, readChildElements, renderVoidElement, type EbmlElement } from '@dantheman827/taglib-ts/matroska/ebml/ebmlElement.js';
import { ByteVectorStream } from '@dantheman827/taglib-ts/toolkit/byteVectorStream.js';
import { UnsupportedWebmError, writeWebm } from './webm';

const first = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const second = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const key = 'HOME_TUBE_VIDEO_ID';
let dir: string;
let file: string;

beforeEach(() => {
    dir = mkdtempSync(join(realpathSync(tmpdir()), 'home-tube-webm-'));
    file = join(dir, 'clip.webm');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fixture() {
    execFileSync('ffmpeg', [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=s=96x64:r=12:d=1',
        '-c:v',
        'libvpx-vp9',
        '-g',
        '3',
        '-cluster_time_limit',
        '180',
        '-metadata',
        'note=保存',
        '-metadata',
        'custom=opaque',
        '-metadata:s:v',
        `${key}=${first}`,
        file,
    ]);
    return readFileSync(file);
}

async function elements(bytes: Buffer) {
    const stream = new ByteVectorStream(bytes);
    const children = async (parent: EbmlElement) => (await readChildElements(stream, parent.offset + parent.headSize, parent.dataSize))!;
    const roots = (await readChildElements(stream, 0, bytes.length))!;
    const items = await children(roots.find(({ id }) => id === EbmlId.Segment)!);
    const tags = items.find(({ id }) => id === EbmlId.Tags)!;
    return { items, children, tags, payload: bytes.subarray(tags.offset + tags.headSize, tags.offset + tags.headSize + tags.dataSize) };
}

it('keeps the original Tag bytes, including unknown elements and a track ID, and never moves clusters or cues', async () => {
    const original = fixture();
    const before = await elements(original);
    // Replace one TagString ID with an unknown two-byte element of the same size.
    const offset = original.indexOf('opaque') - 3;
    expect(original.readUInt16BE(offset)).toBe(EbmlId.TagString);
    original.writeUInt16BE(0x44aa, offset);
    writeFileSync(file, original);
    await writeWebm(file, first);
    const saved = readFileSync(file);
    const after = await elements(saved);
    expect(after.payload.subarray(0, before.payload.length).equals(before.payload)).toBe(true);
    const media = before.items.filter(({ id }) => id === EbmlId.Cluster || id === EbmlId.Cues);
    expect(media.filter(({ id }) => id === EbmlId.Cluster).length).toBeGreaterThan(1);
    expect(media.some(({ id }) => id === EbmlId.Cues)).toBe(true);
    for (const { offset, headSize, dataSize } of media) {
        const end = offset + headSize + dataSize;
        expect(saved.subarray(offset, end).equals(original.subarray(offset, end))).toBe(true);
    }
    await writeWebm(file, second, first);
    // The track has the same old UUID, so a global string replace would corrupt it.
    expect(saved.indexOf(first)).toBeLessThan(saved.lastIndexOf(first));
    saved.write(second, saved.lastIndexOf(first));
    expect(readFileSync(file).equals(saved)).toBe(true);
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-of', 'json', '-show_entries', 'format_tags:stream_tags', file], { encoding: 'utf8' }));
    expect(probe.format.tags).toMatchObject({ [key]: second, NOTE: '保存' });
    expect(probe.streams[0].tags[key]).toBe(first);
});

it('rejects a stale SeekHead entry before making any file edits', async () => {
    const original = fixture();
    const { items, children } = await elements(original);
    const entries = await children(items.find(({ id }) => id === EbmlId.SeekHead)!);
    const position = (await children(entries[0])).find(({ id }) => id === EbmlId.SeekPosition)!;
    original[position.offset + position.headSize + position.dataSize - 1]++;
    writeFileSync(file, original);
    const failed = writeWebm(file, first);
    await expect(failed).rejects.toBeInstanceOf(UnsupportedWebmError);
    await expect(failed).rejects.toThrow(/stale Seek/);
    expect(readFileSync(file).equals(original)).toBe(true);
});

it('does not append an ID that would be invisible without a SeekHead', async () => {
    const original = fixture();
    const { items } = await elements(original);
    for (const item of items) {
        if (item.id === EbmlId.SeekHead || item.id === EbmlId.Tags) original.set(renderVoidElement(item.headSize + item.dataSize).data, item.offset);
    }
    writeFileSync(file, original);
    await expect(writeWebm(file, first)).rejects.toThrow(/missing SeekHead/);
    expect(readFileSync(file).equals(original)).toBe(true);
});

it('retries short reads and reports unexpected EOF as an I/O failure', async () => {
    fixture();
    const actual = fs.readSync;
    const partial = (fd: number, bytes: Buffer, offset: number, length: number, position: number) => actual(fd, bytes, offset, Math.min(2, length), position);
    const read = jest
        .spyOn(fs, 'readSync')
        .mockReturnValueOnce(0)
        .mockImplementation(partial as typeof fs.readSync);
    try {
        const failed = writeWebm(file, first);
        await expect(failed).rejects.toThrow(/Incomplete WebM metadata read/);
        await expect(failed).rejects.not.toBeInstanceOf(UnsupportedWebmError);
        await writeWebm(file, first);
    } finally {
        read.mockRestore();
    }
});

it('reports a short write as an I/O failure', async () => {
    fixture();
    const write = jest.spyOn(fs, 'writeSync').mockReturnValueOnce(0);
    try {
        const failed = writeWebm(file, first);
        await expect(failed).rejects.toThrow(/Incomplete WebM metadata write/);
        await expect(failed).rejects.not.toBeInstanceOf(UnsupportedWebmError);
    } finally {
        write.mockRestore();
    }
});

it('requires a matching previous global UUID and preserves system errors', async () => {
    await expect(writeWebm(file, first)).rejects.toMatchObject({ code: 'ENOENT' });
    fixture();
    await expect(writeWebm(file, second, first)).rejects.toThrow(/missing or invalid video ID/);
    await writeWebm(file, first);
    const tagged = readFileSync(file);
    await expect(writeWebm(file, second)).rejects.toThrow(/ambiguous/);
    await expect(writeWebm(file, first, second)).rejects.toThrow(/unexpected video ID/);
    expect(readFileSync(file).equals(tagged)).toBe(true);
});
