import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UnsupportedMovieError, writeMovie } from './movie';

const id = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const next = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const uint = (n: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(n);
    return bytes;
};
const atom = (type: string, ...data: Buffer[]) => {
    const body = Buffer.concat([Buffer.from(type), ...data]);
    return Buffer.concat([uint(body.length + 4), body]);
};
const ftyp = atom('ftyp', Buffer.from('isom'), uint(0), Buffer.from('isommp42'));
const mdat = atom('mdat', Buffer.from('opaque media bytes'));
const opaque = atom('abcd', Buffer.from('unknown metadata'));

// A minimal movie for isolating the editor from probing and stream validation.
// The full CLI tests exercise the same layouts with playable media.
function fixture(width: number, extra: Buffer = Buffer.alloc(0), flags = 1) {
    const movie = (position: number) => {
        const offsets = Buffer.concat([uint(position), uint(position + 1)]);
        const wide = Buffer.concat([uint(0), uint(position), uint(0), uint(position + 1)]);
        const table = width === 4 ? atom('stco', uint(0), uint(2), offsets) : atom('co64', uint(0), uint(2), wide);
        const data = atom('dinf', atom('dref', uint(0), uint(1), atom('url ', uint(flags))));
        const track = atom('trak', atom('mdia', atom('minf', data, atom('stbl', table))));
        const handler = atom('hdlr', uint(0), uint(0), Buffer.from('mdirappl'), Buffer.alloc(9));
        return atom('moov', track, extra, atom('udta', atom('meta', uint(0), handler, atom('ilst', opaque))));
    };
    return Buffer.concat([ftyp, movie(ftyp.length + movie(0).length + 8), mdat]);
}

let dir: string;
beforeEach(() => {
    dir = mkdtempSync(join(realpathSync(tmpdir()), 'home-tube-movie-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it.each(['mp4', 'mov'])('changes only the new item, ancestor sizes and chunk positions in a fast-start %s', async (ext) => {
    for (const width of [4, 8]) {
        const input = join(dir, 'input.' + ext);
        const output = join(dir, width + '.' + ext);
        const split = join(dir, 'copy-' + width + '.' + ext);
        const original = fixture(width);
        writeFileSync(input, original);
        await writeMovie(input, output, id);
        const edited = readFileSync(output);
        const delta = edited.length - original.length;
        const tag = edited.indexOf('----') - 4;
        expect(edited.readUInt32BE(tag)).toBe(delta);
        expect(edited.subarray(tag, tag + delta).includes(id)).toBe(true);
        const reverted = Buffer.concat([edited.subarray(0, tag), edited.subarray(tag + delta)]);
        for (const atom of ['moov', 'udta', 'meta', 'ilst']) {
            const offset = reverted.indexOf(atom) - 4;
            reverted.writeUInt32BE(reverted.readUInt32BE(offset) - delta, offset);
        }
        const table = reverted.indexOf(width === 4 ? 'stco' : 'co64');
        for (const end of [table + 12 + width, table + 12 + width * 2]) {
            reverted.writeUInt32BE(reverted.readUInt32BE(end - 4) - delta, end - 4);
        }
        expect(reverted.equals(original)).toBe(true);
        await writeMovie(output, split, next, id);
        edited.write(next, edited.indexOf(id));
        expect(readFileSync(split).equals(edited)).toBe(true);
    }
});

it.each([
    ['fragmented video', atom('mvex'), 1],
    ['non-local media', Buffer.alloc(0), 0],
    ['QuickTime item location', atom('meta', atom('iloc')), 1],
    ['ISO item location', atom('meta', uint(0), atom('iloc')), 1],
] as const)('declines %s before writing a staged MOV', async (_, extra, flags) => {
    const input = join(dir, 'input.mov');
    const output = join(dir, 'copy.mov');
    writeFileSync(input, fixture(4, extra, flags));
    await expect(writeMovie(input, output, id)).rejects.toBeInstanceOf(UnsupportedMovieError);
    expect(existsSync(output)).toBe(false);
});
