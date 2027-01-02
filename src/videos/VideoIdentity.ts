import { execFile, execFileSync, spawnSync } from 'child_process';
import { existsSync, lstatSync, statSync, Stats } from 'fs';
import { stat } from 'fs/promises';
import { basename, dirname, extname, join, resolve } from 'path';
import { isDeepStrictEqual, promisify } from 'util';
import { formatTimeInSecond } from '../utils/TimeUtils';
import type { VideoMeta } from '../types';

const tag = 'home_tube_video_id';
const run = promisify(execFile);
const options = { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true } as const;

export const isVideoId = (value: string): boolean =>
    typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

export class UnsupportedRemuxError extends Error {}

type Tags = Record<string, string>;
type Stream = {
    index: number;
    codec_type: string;
    codec_name?: string;
    codec_tag_string?: string;
    width?: number;
    height?: number;
    disposition: { default: number; attached_pic: number };
    tags?: Tags;
};

type Probe = {
    format: { format_name: string; duration?: string; tags?: Tags };
    streams: Stream[];
    chapters?: unknown[];
};

const probeBinary = (ffmpeg?: string): string => {
    if (ffmpeg && dirname(ffmpeg) !== '.') {
        const sibling = join(dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
        if (existsSync(sibling)) return sibling;
    }
    return 'ffprobe';
};

const probeArgs = (path: string, verify = false): string[] => {
    const fields = 'format=format_name,duration:format_tags:stream=index,codec_name,codec_type,width,height:stream_disposition=default,attached_pic';
    const details =
        ':stream=codec_tag_string,sample_rate,channel_layout,channels,pix_fmt,sample_aspect_ratio,color_range,color_space,color_transfer,color_primaries,start_time,duration,extradata_hash:stream_disposition:stream_tags:stream_side_data:chapter=start_time,end_time:chapter_tags';
    return [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-of',
        'json',
        ...(verify ? ['-show_data_hash', 'sha256'] : []),
        '-show_entries',
        fields + (verify ? details : ''),
        resolve(path),
    ];
};

const parseProbe = (json: string): Probe => {
    const data: Probe = JSON.parse(json);
    if (!data.format?.format_name || !Array.isArray(data.streams) || !data.streams.some(isVideo)) throw new Error('Cannot identify a video stream');
    return data;
};

const probe = (path: string, ffmpeg?: string, verify = false): Probe =>
    parseProbe(execFileSync(probeBinary(ffmpeg), probeArgs(path, verify), { ...options, stdio: 'pipe' }));

const probeAsync = async (path: string, ffmpeg?: string): Promise<Probe> => parseProbe((await run(probeBinary(ffmpeg), probeArgs(path), options)).stdout);
const isVideo = (stream: Stream): boolean => stream.codec_type === 'video' && !stream.disposition.attached_pic;

// Only container tags identify a registration. A probe failure must never look like an untagged video.
const videoId = ({ format }: Probe): string | undefined => {
    const matches = Object.entries(format.tags ?? {}).filter(([key]) => key.toLowerCase() === tag);
    if (!matches.length) return;
    if (matches.length !== 1 || !isVideoId(matches[0][1])) throw new Error('Invalid or ambiguous HomeTube video ID');
    return matches[0][1];
};

export const readVideoId = (path: string, ffmpeg?: string): string | undefined => videoId(probe(path, ffmpeg));
export const readVideoIdAsync = async (path: string, ffmpeg?: string): Promise<string | undefined> => videoId(await probeAsync(path, ffmpeg));

const metadata = (path: string, { format, streams }: Probe, file: Stats): VideoMeta => {
    const videos = streams.filter(isVideo);
    const video = videos.find((s) => s.disposition.default) ?? videos[0];
    const audio = streams.filter((s) => s.codec_type === 'audio');
    const sound = audio.find((s) => s.disposition.default) ?? audio[0];
    const length = Number(format.duration);
    if (!video.codec_name || !video.width || !video.height || !Number.isFinite(length) || length <= 0 || (sound && !sound.codec_name)) {
        throw new Error('Incomplete video metadata');
    }
    return {
        name: basename(path),
        length,
        duration: formatTimeInSecond(length),
        width: video.width,
        height: video.height,
        vcodec: video.codec_name,
        ...(sound ? { acodec: sound.codec_name } : {}),
        fileSize: file.size,
        mtime: file.mtime.getTime(),
    };
};

export const probeVideoMeta = (path: string, ffmpeg?: string): VideoMeta => metadata(path, probe(path, ffmpeg), statSync(path));

export const readVideoInfoAsync = async (path: string, ffmpeg?: string): Promise<{ id?: string; meta?: VideoMeta }> => {
    const info = await probeAsync(path, ffmpeg);
    const id = videoId(info);
    return id ? { id, meta: metadata(path, info, await stat(path)) } : {};
};

const checkSource = (path: string, ffmpeg?: string): Probe => {
    const file = lstatSync(path);
    if (!file.isFile()) throw new Error('Expected a regular input video');
    const input = probe(path, ffmpeg, true);
    const ext = extname(path).toLowerCase();
    const format = input.format.format_name.split(',');
    if (!(['.mkv', '.webm'].includes(ext) ? format.includes('matroska') : ['.mp4', '.m4v', '.mov'].includes(ext) && format.includes('mov'))) {
        throw new Error('Unsupported video container');
    }
    videoId(input);
    metadata(path, input, file);
    for (const stream of input.streams) {
        if (stream.codec_type === 'attachment' && ext === '.mkv') continue;
        if (stream.codec_tag_string === 'tmcd' && stream.tags?.timecode && input.streams.some((s) => isVideo(s) && s.tags?.timecode === stream.tags?.timecode))
            continue;
        if (!stream.codec_name || (ext === '.m4v' && stream.disposition.attached_pic)) {
            throw new UnsupportedRemuxError('Cannot preserve this video track');
        }
    }
    return input;
};

export const assertCanWriteVideoId = (path: string, ffmpeg?: string): void => {
    checkSource(path, ffmpeg);
};

const inputArgs = (path: string) => ['-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file', '-i', resolve(path), '-map', '0', '-c', 'copy'];

// These checksums are transient integrity checks on the copied packets, never used for identity.
const streamChecksums = (path: string, ffmpeg: string): string => {
    const result = execFileSync(ffmpeg, [...inputArgs(path), '-f', 'streamhash', '-hash', 'sha256', '-'], { ...options, stdio: 'pipe' });
    if (!/^\d+,/m.test(result)) throw new Error('Missing stream checksums');
    return result;
};

const preservedTags = ({ format }: Probe, remux: boolean) => {
    const tags = Object.fromEntries(
        Object.entries(format.tags ?? {}).filter(([key, value]) => {
            // FFmpeg records its own muxer version when writing a new container.
            return key.toLowerCase() !== tag && !(remux && key.toLowerCase() === 'encoder' && /^Lavf[\d.]+$/.test(value));
        })
    );
    // MOV can expose the same timestamp in both the movie header and the metadata dictionary.
    const timestamp = tags.creation_time?.split(';');
    if (remux && timestamp?.length === 2 && timestamp[0] === timestamp[1]) tags.creation_time = timestamp[0];
    return tags;
};

// Also used to reconstruct an already published video from a pre-tag-editor journal.
const remuxVideo = (source: Probe, input: string, output: string, id: string, ffmpeg: string) => {
    const args = [...inputArgs(input), '-n', '-map_metadata', '0', '-map_chapters', '0', '-metadata', `${tag}=${id}`];
    if (extname(input).toLowerCase() !== '.mkv') {
        args.push('-movflags', '+use_metadata_tags+faststart');
        // Otherwise FFmpeg appends a duplicate bitrate box to the subtitle extradata.
        if (source.streams.some((s) => s.codec_name === 'mov_text')) args.push('-write_btrt', '0');
        const timestamp = source.format.tags?.creation_time?.split(';');
        if (timestamp?.length === 2) args.push('-metadata', `creation_time=${timestamp[1]}`);
        // The MOV muxer recreates timecode tracks from the video tag. Require an exact match below.
        for (const stream of source.streams) {
            if (stream.codec_type === 'data' && stream.codec_tag_string === 'tmcd') args.push('-map', `-0:${stream.index}`);
        }
    }
    execFileSync(ffmpeg, [...args, resolve(output)], { ...options, stdio: 'pipe' });
};

// Both libraries are async. Keep the synchronous journal's exclusive access until
// the editor has closed the staged file. Only a known format refusal is a hold.
const editTags = (input: string, output: string, id: string, previous?: string) => {
    const args = [require.resolve('./tags/edit'), resolve(input), resolve(output), id];
    if (previous) args.push(previous);
    const child = spawnSync(process.execPath, args, options);
    if (child.error) throw child.error;
    if (child.status === 0) return;
    if (child.status === 2) throw new UnsupportedRemuxError(child.stdout.trim() || 'Unsupported video metadata');
    throw new Error(child.stderr.trim() || `Tag editor stopped (${child.signal ?? child.status})`);
};

// The caller owns the staging directory. Publish only after this function returns successfully.
export const writeVideoId = (input: string, output: string, id: string, ffmpeg = 'ffmpeg', legacy = false): void => {
    if (!isVideoId(id)) throw new Error('Invalid HomeTube video ID');
    const ext = extname(input).toLowerCase();
    if (ext !== extname(output).toLowerCase()) throw new Error('Cannot change video container');
    if (lstatSync(output, { throwIfNoEntry: false })) throw new Error('Output already exists');
    const source = checkSource(input, ffmpeg);
    const remux = legacy || ext === '.mkv' || ext === '.m4v';
    if (remux) remuxVideo(source, input, output, id, ffmpeg);
    else editTags(input, output, id, videoId(source));
    const result = probe(output, ffmpeg, true);
    if (videoId(result) !== id) throw new UnsupportedRemuxError('Video ID did not survive tagging');
    if (!isDeepStrictEqual(preservedTags(source, remux), preservedTags(result, remux)))
        throw new UnsupportedRemuxError('Container tags changed during tagging');
    if (!isDeepStrictEqual(source.chapters, result.chapters)) throw new UnsupportedRemuxError('Chapters changed during tagging');
    if (
        !isDeepStrictEqual(source.streams, result.streams) ||
        source.format.duration !== result.format.duration ||
        streamChecksums(input, ffmpeg) !== streamChecksums(output, ffmpeg)
    ) {
        throw new UnsupportedRemuxError('Media streams changed during tagging');
    }
};
