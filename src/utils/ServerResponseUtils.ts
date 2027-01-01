import { ServerResponse } from 'http';
import { Values } from '@otchy/sim-doc-db/dist/types';
import { ErrorResponse, StaticFileResponse } from '../types';

// The index uses "length" for a category. Only a detail response can supply seconds.
export const videoValues = ({ length, ...values }: Values, view: 'summary' | 'details'): Values => {
    if (typeof length === 'string') {
        values.lengthTag = length;
        if (view === 'summary') values.length = length; // Older clients read the category here.
    }
    return values;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const isErrorResponse = (candidate: any): candidate is ErrorResponse => {
    return (
        Number.isInteger(candidate?.status) &&
        [400, 403, 404, 405, 409, 500].includes(candidate?.status) &&
        typeof candidate?.message === 'string' &&
        candidate?.message?.length > 0
    );
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const isStaticFileResponse = (candidate: any): candidate is StaticFileResponse => {
    return Object.keys(candidate).length === 1 && typeof candidate?.path === 'string';
};

export const BAD_REQUEST = {
    status: 400,
    message: 'Bad Request',
} as ErrorResponse;

export const FORBIDDEN: ErrorResponse = { status: 403, message: 'Read only' };

export const NOT_FOUND = {
    status: 404,
    message: 'Not Found',
} as ErrorResponse;

export const METHOD_NOT_ALLOWED = {
    status: 405,
    message: 'Method Not Allowed',
} as ErrorResponse;

export const CONFLICT: ErrorResponse = {
    status: 409,
    message: 'Conflict',
};

export const INTERNAL_SERVER_ERROR = {
    status: 500,
    message: 'Internal Server Error',
} as ErrorResponse;

type ResponseHeaders = {
    'Content-Type': string;
    'Access-Control-Allow-Origin'?: string;
    'Cache-Control'?: string;
};

const buildResponseHeaders = (contentType: string, origin: string | undefined, maxAge = 0): ResponseHeaders => {
    const responseHeaders = {
        'Content-Type': contentType,
    } as ResponseHeaders;
    if (origin) {
        responseHeaders['Access-Control-Allow-Origin'] = origin;
    }
    if (maxAge > 0) {
        responseHeaders['Cache-Control'] = `public, max-age=${maxAge * 1000}, immutable`;
    } else {
        responseHeaders['Cache-Control'] = 'no-store';
    }
    return responseHeaders;
};

export const buildJsonResponseHeaders = (origin: string | undefined, maxAge = 0): ResponseHeaders => {
    return buildResponseHeaders('application/json; charset=UTF-8', origin, maxAge);
};

const buildPlainTextResponseHeaders = (origin: string | undefined, maxAge = 0): ResponseHeaders => {
    return buildResponseHeaders('text/plain; charset=UTF-8', origin, maxAge);
};

export const writeErrorResponse = (res: ServerResponse, errorResponse: ErrorResponse, origin: string | undefined): void => {
    res.writeHead(errorResponse.status, errorResponse.message, buildPlainTextResponseHeaders(origin));
    res.end();
};

export const writeBadRequest = (res: ServerResponse, origin: string | undefined): void => {
    writeErrorResponse(res, BAD_REQUEST, origin);
};

export const writeNotFound = (res: ServerResponse, origin: string | undefined): void => {
    writeErrorResponse(res, NOT_FOUND, origin);
};

export const writeMethodNotAllowed = (res: ServerResponse, origin: string | undefined): void => {
    writeErrorResponse(res, METHOD_NOT_ALLOWED, origin);
};

export const writeInternalServerError = (res: ServerResponse, origin: string | undefined): void => {
    writeErrorResponse(res, INTERNAL_SERVER_ERROR, origin);
};
