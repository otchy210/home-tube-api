import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePath } from '../utils/PathUtils';
import { isVideoId, readVideoId } from '../videos/VideoIdentity';
import { main } from './cli';

jest.setTimeout(60000);

const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-n', ...args], { stdio: 'pipe' });
const atom = (type: string, ...payload: Buffer[]) => {
    const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(type), ...payload]);
    bytes.writeUInt32BE(bytes.length);
    return bytes;
};
const privateBox = atom('uuid', Buffer.from('aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa', 'hex'), Buffer.from('opaque payload'));
// QuickTime may end the metadata with a zero-size copyright field.
const author = Buffer.concat([Buffer.alloc(4), Buffer.from('©aut', 'latin1'), Buffer.alloc(4), Buffer.from('example')]);

// FFmpeg's MOV muxer drops attached pictures. Add a JPEG to the final udta
// box of this synthetic QuickTime file without changing its media offsets.
function addCover(file: string) {
    const jpeg = ffmpeg('-f', 'lavfi', '-i', 'color=blue:s=32x32', '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1');
    const handler = atom('hdlr', Buffer.alloc(8), Buffer.from('mdirappl'), Buffer.alloc(9));
    const picture = atom('covr', atom('data', Buffer.from([0, 0, 0, 13, 0, 0, 0, 0]), jpeg));
    const cover = atom('meta', Buffer.alloc(4), handler, atom('ilst', picture), author);
    const movie = readFileSync(file);
    for (const type of ['moov', 'udta']) {
        const offset = movie.lastIndexOf(type) - 4;
        const size = movie.readUInt32BE(offset);
        expect(offset + size).toBe(movie.length);
        movie.writeUInt32BE(size + cover.length, offset);
    }
    writeFileSync(file, Buffer.concat([movie, cover]));
}

function createVideo(file: string, ext: string) {
    const inputs = ['-f', 'lavfi', '-i', 'testsrc2=s=96x64:r=12:d=1', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=1', '-metadata', 'title=旅行'];
    if (ext === 'mov') {
        ffmpeg(...inputs, '-c:v', 'libx264', '-c:a', 'pcm_s16le', '-timecode', '01:00:00:00', file);
        addCover(file);
    } else if (ext === 'webm') {
        ffmpeg(...inputs, '-c:v', 'libvpx-vp9', '-c:a', 'libopus', '-metadata', 'custom=keep', '-g', '3', '-cluster_time_limit', '180', file);
    } else {
        ffmpeg(...inputs, '-c:v', 'libx264', '-c:a', 'aac', '-metadata', 'custom=keep', '-movflags', '+faststart+use_metadata_tags', file);
        appendFileSync(file, privateBox);
    }
}

// Keep packet timing, payload hashes and all stream metadata, excluding only
// physical packet offsets and the global ID that the migration must change.
function inspect(file: string, id?: string) {
    const fields =
        'format=duration:format_tags:stream:stream_tags:stream_disposition:chapter:packet=stream_index,pts,dts,duration,size,data_hash:packet_side_data';
    const probe = (...options: string[]) =>
        JSON.parse(
            execFileSync('ffprobe', ['-v', 'error', '-of', 'json', '-show_data_hash', 'sha256', ...options, '-show_entries', fields, file], {
                encoding: 'utf8',
            })
        );
    const result = probe();
    const tags = result.format.tags;
    const keys = Object.keys(tags).filter((k) => k.toLowerCase() === 'home_tube_video_id');
    expect(keys.map((k) => tags[k])).toEqual(id ? [id] : []);
    for (const key of keys) delete tags[key];
    if (file.endsWith('.mp4')) {
        const bytes = readFileSync(file);
        expect(bytes.includes(privateBox)).toBe(true);
        expect(bytes.indexOf('moov')).toBeLessThan(bytes.indexOf('mdat'));
    } else if (file.endsWith('.mov')) {
        expect(readFileSync(file).includes(author)).toBe(true);
    } else if (file.endsWith('.webm')) {
        const seek = probe('-read_intervals', '0.7%+#1', '-select_streams', 'v:0');
        expect(seek.packets[0].pts).toBeGreaterThan(0);
        result.seek = seek.packets;
    }
    return result;
}

it('reports a mismatched MP4 metadata handler in preview and apply without modifying the source', () => {
    const area = mkdtempSync(join(realpathSync(tmpdir()), 'home-tube-tags-'));
    try {
        const root = join(area, 'library');
        const file = join(root, 'clip.mp4');
        const legacy = parsePath(file).metaDir;
        mkdirSync(legacy, { recursive: true });
        const props = join(legacy, 'properties.json');
        writeFileSync(props, '{"stars":4}');
        ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=96x64:r=12:d=1', '-c:v', 'libx264', '-metadata', 'title=example', file);
        const original = readFileSync(file);
        const handler = original.lastIndexOf('hdlr') + 12;
        expect(original.toString('ascii', handler, handler + 4)).toBe('mdir');
        original.write('mdta', handler);
        writeFileSync(file, original);

        const reason = 'Unsupported or malformed movie metadata: moov/udta/meta/hdlr expected mdir without keys, found mdta';
        const warn = jest.fn();
        const preview = JSON.parse(main([root, '--dry-run'], warn));
        expect(preview).toMatchObject({ ready: 0, held: 1, reports: [{ path: 'clip.mp4', status: 'held', action: 'migrate', reason }] });
        expect(warn).toHaveBeenCalledWith('[WARN] clip.mp4: ' + reason);
        const result = JSON.parse(main([root, '--apply', '--backup', join(area, 'backup')]));
        expect(result).toMatchObject({ completed: 0, held: 1, reports: [{ path: 'clip.mp4', status: 'held', reason }] });
        expect(readFileSync(file).equals(original)).toBe(true);
        expect(readFileSync(props, 'utf8')).toBe('{"stars":4}');
    } finally {
        rmSync(area, { recursive: true, force: true });
    }
});

it.each(['mp4', 'mov', 'webm'])('preserves existing %s data through preview, migration, split and rollback', (ext) => {
    const area = mkdtempSync(join(realpathSync(tmpdir()), 'home-tube-tags-'));
    try {
        const root = join(area, 'library');
        const file = join(root, 'clip.' + ext);
        const legacy = parsePath(file).metaDir;
        const props = JSON.stringify({ stars: 4, tags: ['trip'] });
        mkdirSync(legacy, { recursive: true });
        writeFileSync(join(legacy, 'properties.json'), props);
        createVideo(file, ext);
        const original = readFileSync(file);
        const before = inspect(file);
        if (ext === 'mov') {
            expect(before.streams).toContainEqual(expect.objectContaining({ codec_tag_string: 'tmcd' }));
            expect(before.streams).toContainEqual(expect.objectContaining({ codec_name: 'mjpeg', disposition: expect.objectContaining({ attached_pic: 1 }) }));
        }
        const run = (...args: string[]) => JSON.parse(main([root, ...args]));
        expect(run().reports).toEqual([expect.objectContaining({ status: 'ready' })]);
        expect(readFileSync(file).equals(original)).toBe(true);
        const backup = join(area, 'migration');
        expect(run('--apply', '--backup', backup)).toMatchObject({ completed: 1, held: 0 });
        const id = readVideoId(file)!;
        expect(isVideoId(id)).toBe(true);
        expect(inspect(file, id)).toEqual(before);
        const published = readFileSync(file);
        const name = 'copy.' + ext;
        const copy = join(root, name);
        const split = join(area, 'split');
        copyFileSync(file, copy);
        expect(run('--split', name, '--apply', '--backup', split)).toMatchObject({ completed: 1, held: 0 });
        const newId = readVideoId(copy)!;
        expect(isVideoId(newId)).toBe(true);
        expect(newId).not.toBe(id);
        expect(inspect(copy, newId)).toEqual(before);
        expect(readFileSync(file).equals(published)).toBe(true);
        expect(readFileSync(join(root, '.home-tube', newId, 'properties.json'), 'utf8')).toBe(props);
        expect(run('--rollback', '--backup', split).status).toBe('restored');
        expect(readFileSync(copy).equals(published)).toBe(true);
        unlinkSync(copy);
        expect(run('--rollback', '--backup', backup).status).toBe('restored');
        expect(readFileSync(file).equals(original)).toBe(true);
        expect(readFileSync(join(legacy, 'properties.json'), 'utf8')).toBe(props);
    } finally {
        rmSync(area, { recursive: true, force: true });
    }
});
