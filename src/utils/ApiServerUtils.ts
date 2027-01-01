import { fstatSync, lstatSync, ReadStream } from 'fs';
import { ServerResponse } from 'http';
import { basename, dirname } from 'path';
import send from 'send';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { DEFAULT_API_PORT } from '../const';
import { AnyRequestHandler, ApiServerConfig, Json, RequestContext, RequestHandlerResponse, RequestParams } from '../types';
import { useStorageManager } from '../videos/StorageManager';
import { isCurrent, locations } from '../videos/VideoLocation';
import { getDefaultAppConfigPath } from './AppConfigUtils';
import logger from './logger';
import {
    buildJsonResponseHeaders,
    isErrorResponse,
    isStaticFileResponse,
    writeBadRequest,
    writeErrorResponse,
    writeInternalServerError,
    writeMethodNotAllowed,
    writeNotFound,
} from './ServerResponseUtils';

export const parseArgv = (): ApiServerConfig => {
    const defaultAppConfig = getDefaultAppConfigPath();
    return yargs(hideBin(process.argv))
        .option('port', {
            type: 'number',
            description: `API server port [default: ${DEFAULT_API_PORT}]`,
        })
        .option('appConfig', {
            type: 'string',
            description: `HomeTube config file path [default: ${defaultAppConfig}]`,
        })
        .help()
        .parseSync();
};

const supportedMethods = ['GET', 'POST', 'DELETE', 'OPTIONS'];

export const parseUrl = (url: string): { urlPath: string; params?: RequestParams } => {
    const charIndex = url.indexOf('?');
    if (charIndex < 0) {
        return { urlPath: url };
    }
    const urlPath = url.substring(0, charIndex);
    if (charIndex === url.length - 1) return { urlPath };
    const params = url
        .substring(charIndex + 1)
        .split('&')
        .filter(Boolean)
        .reduce<RequestParams>((map, pair) => {
            const separator = pair.indexOf('=');
            if (separator < 1) throw new URIError('Expected a query parameter with a value');
            const key = decodeURIComponent(pair.slice(0, separator));
            if (key === '__proto__') throw new URIError('Invalid parameter name');
            const value = pair.slice(separator + 1);
            const decodedValue = decodeURIComponent(value.replace(/\+/g, ' '));
            if (Object.hasOwn(map, key)) {
                if (key === 'key') throw new URIError('Duplicate video key');
                console.warn(`Duplicate param name is not allowed: "${key}" has "${map[key]}" already / skipped "${decodedValue}"`);
                return map;
            }
            // Identifiers, names and folder paths are literal strings, even for a directory named "2026".
            if (key === 'key' || (urlPath === '/rename' && key === 'name') || (urlPath === '/move' && key === 'dest')) {
                if (decodedValue.includes('\0')) throw new URIError('Invalid path parameter');
                map[key] = decodedValue;
                return map;
            }
            try {
                map[key] = JSON.parse(decodedValue);
            } catch {
                // treat all parse errors as string value
                map[key] = decodedValue;
            }
            return map;
        }, {});
    return { urlPath, params };
};

export const handleRequestEnd = async (context: RequestContext, response: ServerResponse, handler: AnyRequestHandler): Promise<void> => {
    let handlerResponse: RequestHandlerResponse | undefined;
    const origin = context.request?.headers?.origin;
    try {
        // An initial scan must cover every root before a key can be resolved.
        // Configuration and progress remain available while the scan is running.
        if (handler.path !== '/serverStatus' && handler.path !== '/appConfig') await useStorageManager().ready();
        switch (context.request.method) {
            case 'GET':
                if (handler?.get === undefined) {
                    writeMethodNotAllowed(response, origin);
                    return;
                }
                handlerResponse = await handler.get(context);
                break;
            case 'POST':
                if (handler?.post === undefined) {
                    writeMethodNotAllowed(response, origin);
                    return;
                }
                handlerResponse = await handler.post(context);
                break;
            case 'DELETE':
                if (handler?.delete === undefined) {
                    writeMethodNotAllowed(response, origin);
                    return;
                }
                handlerResponse = await handler.delete(context);
                break;
        }
        if (handlerResponse === undefined) {
            writeBadRequest(response, origin);
        } else {
            const { maxAge, body, status = 200 } = handlerResponse;
            if (isErrorResponse(body)) {
                writeErrorResponse(response, body, origin);
            } else if (isStaticFileResponse(body)) {
                // Only the file name is a URL component. The server-selected directory may be inside .home-tube.
                const expected = lstatSync(body.path, { bigint: true, throwIfNoEntry: false });
                const video = locations.get(body.path);
                if (!expected?.isFile() || (video && (video.key !== context.params?.key || !isCurrent(video)))) {
                    writeNotFound(response, origin);
                    return;
                }
                const options: send.SendOptions = { root: dirname(body.path) };
                if (maxAge && maxAge > 0) {
                    options.cacheControl = true;
                    options.maxAge = maxAge * 1000;
                    options.immutable = true;
                }
                send(context.request, encodeURIComponent(basename(body.path)), options)
                    .on('stream', (stream: ReadStream) => {
                        // send opens asynchronously. Check the opened file before
                        // allowing a reused path to supply bytes to this request.
                        stream.once('open', (fd) => {
                            try {
                                const actual = fstatSync(fd, { bigint: true });
                                if (
                                    actual.dev === expected.dev &&
                                    actual.ino === expected.ino &&
                                    actual.ctimeNs === expected.ctimeNs &&
                                    (!video || (locations.get(video.path)?.key === video.key && isCurrent(video)))
                                )
                                    return;
                            } catch (error) {
                                logger.warn('Could not verify media file', error);
                            }
                            stream.destroy();
                            response.removeHeader('Content-Range');
                            response.removeHeader('Content-Length');
                            writeNotFound(response, origin);
                        });
                    })
                    .on('headers', (res) => {
                        res.setHeader('Access-Control-Allow-Origin', '*');
                        if (!maxAge) res.setHeader('Cache-Control', 'no-store');
                    })
                    .pipe(response);
            } else {
                response.writeHead(status, buildJsonResponseHeaders(origin, maxAge));
                response.write(JSON.stringify(body));
                response.end();
            }
        }
    } catch (e) {
        logger.error(e);
        writeInternalServerError(response, origin);
    }
};

export const handleRequest = (context: RequestContext, response: ServerResponse, requestHandlers: Map<string, AnyRequestHandler>) => {
    const { method, url } = context.request;
    const origin = context.request?.headers?.origin;
    if (method === undefined) {
        writeBadRequest(response, origin);
        return;
    }
    if (!supportedMethods.includes(method)) {
        writeMethodNotAllowed(response, origin);
        return;
    }
    if (method === 'OPTIONS') {
        const responseHeaders = {
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Allow-Methods': supportedMethods.join(', '),
            'Access-Control-Allow-Headers': 'Content-Type',
            'Access-Control-Max-Age': 7200,
        };
        response.writeHead(204, responseHeaders);
        response.end();
        return;
    }
    if (url === undefined) {
        writeNotFound(response, origin);
        return;
    }

    let urlParams;
    try {
        urlParams = parseUrl(url);
    } catch {
        writeBadRequest(response, origin);
        return;
    }
    const handler = requestHandlers.get(urlParams.urlPath);
    if (!handler) {
        writeNotFound(response, origin);
        return;
    }
    if (urlParams.params) {
        context.params = urlParams.params;
    }

    const bodyChunks = new Array<Uint8Array>();
    context.request.on('data', (chunk) => {
        bodyChunks.push(chunk);
    });
    context.request.on('end', () => {
        if (bodyChunks.length > 0) {
            const bodyBuffer = Buffer.concat(bodyChunks);
            try {
                context.body = JSON.parse(bodyBuffer.toString()) as Json;
            } catch {
                writeBadRequest(response, origin);
                return;
            }
        }
        void handleRequestEnd(context, response, handler);
    });
};
