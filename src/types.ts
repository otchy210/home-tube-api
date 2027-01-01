import { IncomingMessage } from 'http';
import ApiServer from './ApiServer';

export type ApiServerConfig = {
    host?: string;
    port?: number;
    appConfig?: string;
};

export type Storage = {
    path: string;
    enabled: boolean;
};

export type AppConfig = {
    storages: Storage[];
    ffmpeg?: string;
};

export type AppConfigValidationError = {
    message: string;
    source: string;
};

export type RequestParams = {
    [key: string]: Json;
};

export type RequestContext = {
    apiServer: ApiServer;
    appConfig: AppConfig;
    request: IncomingMessage;
    params?: RequestParams;
    body?: Json;
};

export type ErrorResponse = {
    status: number;
    message: string;
};

export type StaticFileResponse = {
    path: string;
};

export type RequestHandlerResponse = {
    status?: number;
    maxAge?: number;
    body: Json | ErrorResponse | StaticFileResponse;
};

export type RequestMethod = (context: RequestContext) => RequestHandlerResponse;

export type AsyncRequestMethod = (context: RequestContext) => Promise<RequestHandlerResponse>;

export type RequestHandler = {
    path: string;
    get?: RequestMethod;
    post?: RequestMethod;
    delete?: RequestMethod;
};

export type AnyRequestHandler = {
    path: string;
    get?: RequestMethod | AsyncRequestMethod;
    post?: RequestMethod | AsyncRequestMethod;
    delete?: RequestMethod | AsyncRequestMethod;
};

type JsonPrimitive = string | number | boolean | null;

type JsonArray = JsonPrimitive[] | JsonArray[] | JsonObject[];

type JsonObject = {
    [key: string]: JsonPrimitive | JsonArray | JsonObject;
};

export type Json = JsonPrimitive | JsonArray | JsonObject;

export type VideoValues = {
    key: string;
    readOnly: boolean;
    path: string;
    name: string;
    names: string[];
    duration?: string;
    lengthTag?: string;
    width?: number;
    height?: number;
    size?: string;
    stars?: Stars;
    tags?: string[];
    mtime?: number;
};

export type VideoDocument = {
    id: number;
    values: VideoValues & {
        /** @deprecated Use lengthTag for the search category. */
        length?: string;
    };
};

export type VideoMeta = {
    name?: string;
    duration?: string;
    length?: number;
    vcodec?: string;
    width?: number;
    height?: number;
    acodec?: string;
    fileSize?: number;
    mtime?: number;
};

export type Stars = 1 | 2 | 3 | 4 | 5;

export type AnalyzedVideo = Required<Omit<VideoMeta, 'acodec'>> & Pick<VideoMeta, 'acodec'>;

export type VideoProperties = {
    stars?: Stars | null;
    tags?: string[] | null;
};

export type VideoDetails = Omit<VideoValues, keyof VideoProperties> & VideoMeta & VideoProperties;

export type AllTags = Record<string, number>;

export const isRequiredVideoMeta = (meta: VideoMeta): meta is AnalyzedVideo => {
    if (meta.length === undefined || !Number.isFinite(meta.length) || meta.length <= 0) return false;
    if (meta.name && meta.duration && meta.vcodec && meta.width && meta.height && meta.fileSize && meta.mtime) {
        return true;
    }
    return false;
};

export type StorageMonitorStatus = 'initialized' | 'reading' | 'waiting' | 'stopped';

export type StorageStatus = {
    [path: string]: {
        size: number;
        status: StorageMonitorStatus;
    };
};

export type FFmpegWoekerStatus = {
    count: number;
    current: string | null;
};

export type ServerStatus = {
    storages: StorageStatus;
    indexedVideo: number;
    meta: FFmpegWoekerStatus;
    thumbnails: FFmpegWoekerStatus;
    snapshot: FFmpegWoekerStatus;
};

export type LengthTag = {
    length: number;
    tag: string;
    label: string;
};

export type SizeTag = {
    size: number;
    tag: string;
    label: string;
};

export type Folder = {
    path: string;
    name: string;
    folders: Folder[];
};
