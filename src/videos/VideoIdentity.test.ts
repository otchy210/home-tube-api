import childProcess, { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
    assertCanWriteVideoId,
    isVideoId,
    probeVideoMeta,
    readVideoId,
    readVideoIdAsync,
    readVideoInfoAsync,
    UnsupportedRemuxError,
    writeVideoId,
} from './VideoIdentity';

jest.setTimeout(30000);

const first = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const key = 'home_tube_video_id';
const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-n', ...args], { stdio: 'pipe' });
const video = ['-f', 'lavfi', '-i', 'testsrc2=s=96x64:r=12:d=1'];
const audio = ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=1'];
const mp4Tags = ['-movflags', '+use_metadata_tags'];
const probe = (path: string) =>
    JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_chapters', '-show_streams', '-of', 'json', path], { encoding: 'utf8' }));

let dir: string;
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'home-tube-identity-'));
});
afterEach(() => {
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
});

it('accepts only canonical lowercase UUID v4 values', () => {
    expect(isVideoId(first)).toBe(true);
    for (const value of [first.toUpperCase(), first.replace('4aaa', '1aaa'), first.replace('-aaaa-aaaaa', '-0aaa-aaaaa'), first + ' ', 'v1.' + first]) {
        expect(isVideoId(value)).toBe(false);
    }
});

it.each(['MP4', 'mov', 'm4v', 'mkv'])('writes and verifies a %s file without modifying its source', async (ext) => {
    const input = join(dir, `sample "01" $.${ext}`);
    const output = join(dir, `out.${ext}`);
    ffmpeg(
        ...video,
        ...audio,
        '-c:v',
        'libx264',
        '-c:a',
        'aac',
        ...(ext === 'mkv' ? [] : mp4Tags),
        '-metadata',
        'creation_time=2024-01-01T00:00:00Z',
        '-metadata',
        'my_cli_optimized=1',
        '-metadata',
        'custom_key=旅行',
        '-metadata:s:a:0',
        'language=jpn',
        input
    );
    const original = readFileSync(input);
    expect(readVideoId(input)).toBeUndefined();
    await expect(readVideoInfoAsync(input)).resolves.toEqual({});
    assertCanWriteVideoId(input);
    writeVideoId(input, output, first);
    expect(readFileSync(input)).toEqual(original);
    expect(readVideoId(output)).toBe(first);
    await expect(readVideoIdAsync(output)).resolves.toBe(first);
    const details = probe(output);
    const tags = details.format.tags;
    expect(tags[ext === 'mkv' ? 'CUSTOM_KEY' : 'custom_key']).toBe('旅行');
    expect(tags[ext === 'mkv' ? 'MY_CLI_OPTIMIZED' : 'my_cli_optimized']).toBe('1');
    expect(details.streams[1].tags.language).toBe('jpn');
    const file = statSync(output);
    const meta = {
        name: `out.${ext}`,
        vcodec: 'h264',
        acodec: 'aac',
        width: 96,
        height: 64,
        length: Number(details.format.duration),
        duration: '0:01',
        fileSize: file.size,
        mtime: file.mtime.getTime(),
    };
    expect(probeVideoMeta(output)).toEqual(meta);
    await expect(readVideoInfoAsync(output)).resolves.toEqual({ id: first, meta });
});

it('reads only the global tag and can explicitly reissue it on a separate copy', async () => {
    const input = join(dir, 'stream.mkv');
    const tagged = join(dir, 'tagged.mkv');
    const copy = join(dir, 'copy.mkv');
    ffmpeg(...video, '-c:v', 'libx264', '-metadata:s:v:0', `${key}=${second}`, input);
    await expect(readVideoIdAsync(input)).resolves.toBeUndefined();
    writeVideoId(input, tagged, first);
    expect(probe(tagged).streams[0].tags.HOME_TUBE_VIDEO_ID).toBe(second);
    expect(readVideoId(tagged)).toBe(first);
    writeVideoId(tagged, copy, second);
    expect(readVideoId(tagged)).toBe(first);
    expect(readVideoId(copy)).toBe(second);
    expect(probeVideoMeta(copy)).not.toHaveProperty('acodec');
});

it('preserves the MP4 fixture timecode track and refuses to clobber a destination', () => {
    const input = 'test/storage1/test-movie.mp4';
    const output = join(dir, 'copy.mp4');
    writeVideoId(input, output, first);
    expect(probe(output).streams[2].tags.timecode).toEqual(probe(input).streams[2].tags.timecode);
    expect(() => writeVideoId(input, output, second)).toThrow('already exists');
    expect(readVideoId(output)).toBe(first);
});

it('preserves subtitles, attachments and chapters in the same Matroska file', () => {
    const input = join(dir, 'movie.mkv');
    const output = join(dir, 'tagged.mkv');
    const sub = join(dir, 'track.srt');
    const chapter = join(dir, 'notes.txt');
    writeFileSync(sub, '1\n00:00:00,000 --> 00:00:00,500\nHello\n');
    writeFileSync(chapter, ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000\ntitle=Chapter\n');
    ffmpeg(
        ...video,
        '-i',
        sub,
        '-i',
        chapter,
        '-map',
        '0',
        '-map',
        '1',
        '-map_chapters',
        '2',
        '-c:v',
        'libx264',
        '-c:s',
        'copy',
        '-attach',
        chapter,
        '-metadata:s:t:0',
        'mimetype=text/plain',
        input
    );
    writeVideoId(input, output, first);
    const result = probe(output);
    expect(result.streams[1].codec_name).toBe('subrip');
    expect(result.streams[2].tags.filename).toBe('notes.txt');
    expect(result.chapters[0].tags.title).toBe('Chapter');
});

it('preserves display rotation', () => {
    const input = join(dir, 'rotated.mp4');
    const output = join(dir, 'tagged.mp4');
    ffmpeg('-display_rotation', '90', '-i', 'test/storage1/test-movie.mp4', '-map', '0:v', '-c', 'copy', input);
    writeVideoId(input, output, first);
    expect(probe(output).streams[0].side_data_list).toEqual(expect.arrayContaining([expect.objectContaining({ rotation: 90 })]));
});

it('preserves MOV text subtitles', () => {
    const input = join(dir, 'sub.mp4');
    const output = join(dir, 'tagged.mp4');
    const sub = join(dir, 'track.srt');
    writeFileSync(sub, '1\n00:00:00,000 --> 00:00:01,000\nHello\n');
    ffmpeg(...video, '-i', sub, '-map', '0', '-map', '1', '-c:v', 'libx264', '-c:s', 'mov_text', input);
    writeVideoId(input, output, first);
    expect(probe(output).streams[1].codec_name).toBe('mov_text');
});

it('distinguishes a missing tag from an invalid, duplicate or unreadable tag', async () => {
    const input = join(dir, 'bad.mp4');
    writeFileSync(input, 'unreadable');
    await expect(readVideoIdAsync(input)).rejects.toThrow();
    expect(() => readVideoId(input)).toThrow();

    const invalid = join(dir, 'invalid.mp4');
    ffmpeg(...video, '-c:v', 'libx264', ...mp4Tags, '-metadata', `${key}=invalid`, invalid);
    expect(() => readVideoId(invalid)).toThrow('Invalid');
    expect(() => writeVideoId(invalid, join(dir, 'copy.mp4'), first)).toThrow('Invalid');

    // FFmpeg normally merges repeated keys on write. Change one byte to produce two real tags.
    const duplicate = join(dir, 'duplicate.mp4');
    ffmpeg(...video, '-c:v', 'libx264', ...mp4Tags, '-metadata', `${key.toUpperCase()}=${first}`, '-metadata', `xome_tube_video_id=${second}`, duplicate);
    expect(readVideoId(duplicate)).toBe(first);
    const bytes = readFileSync(duplicate);
    bytes.write(key, bytes.indexOf('xome_tube_video_id'));
    writeFileSync(duplicate, bytes);
    await expect(readVideoInfoAsync(duplicate)).rejects.toThrow('ambiguous');
});

it('holds unsupported containers and refuses invalid assignments before writing', () => {
    expect(() => assertCanWriteVideoId('test/storage1/test-movie.avi')).toThrow('Unsupported');
    expect(() => writeVideoId('test/storage1/test-movie.mp4', join(dir, 'out.mov'), first)).toThrow('container');
    expect(() => writeVideoId('test/storage1/test-movie.mp4', join(dir, 'out.mp4'), 'not-an-id')).toThrow('Invalid');
});

it('rejects an output with altered packet data even if all metadata matches', () => {
    const input = 'test/storage1/test-movie.mp4';
    const output = join(dir, 'copy.mp4');
    const actual = childProcess.execFileSync;
    jest.spyOn(childProcess, 'execFileSync').mockImplementation((command, args, options) => {
        const result = actual(command, args, options);
        if (args?.includes('streamhash') && args.includes(output)) return result + 'altered';
        return result;
    });
    expect(() => writeVideoId(input, output, first)).toThrow(UnsupportedRemuxError);
    expect(readVideoId(input)).toBeUndefined();
});
