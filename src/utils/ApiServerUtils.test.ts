import { IncomingMessage, ServerResponse } from 'http';
import ApiServer from '../ApiServer';
import { AppConfig, RequestContext, RequestHandler } from '../types';
import { handleRequest, handleRequestEnd, parseArgv, parseUrl } from './ApiServerUtils';
import { buildJsonResponseHeaders, writeBadRequest, writeMethodNotAllowed, writeNotFound } from './ServerResponseUtils';

jest.mock('./ServerResponseUtils');

describe('parseArgv', () => {
    it('reads the port and app config path from the command line', () => {
        const original = process.argv;
        try {
            process.argv = ['node', 'home-tube-api', '--port', '8123', '--appConfig', 'my config.json'];
            expect(parseArgv()).toMatchObject({ port: 8123, appConfig: 'my config.json' });
        } finally {
            process.argv = original;
        }
    });
});

describe('parseUrl', () => {
    it('treats identifiers and file operations as literal strings', () => {
        expect(parseUrl('/move?key=123&dest=2026').params).toEqual({ key: '123', dest: '2026' });
        expect(parseUrl('/rename?name=123.mp4').params).toEqual({ name: '123.mp4' });
        expect(() => parseUrl('/rename?name=bad%00.mp4')).toThrow(URIError);
    });

    it('works', () => {
        expect(parseUrl('/serverStatus?')).toStrictEqual({ urlPath: '/serverStatus' });
        expect(parseUrl('/noparams')).toStrictEqual({
            urlPath: '/noparams',
        });
        expect(parseUrl('/single?a=1')).toStrictEqual({
            urlPath: '/single',
            params: { a: 1 },
        });
        expect(parseUrl('/multiple?a=1&b=true&c=str&d=[1,2,3,4]')).toStrictEqual({
            urlPath: '/multiple',
            params: { a: 1, b: true, c: 'str', d: [1, 2, 3, 4] },
        });
    });
});

describe('ApiServerUtils', () => {
    const mockedApiServer = {} as ApiServer;
    const mockedAppConfig = {} as AppConfig;
    const defaultMockedRequest = { on: jest.fn() } as unknown as IncomingMessage;
    const mockedResponse = {} as ServerResponse;
    const defaultMockedContext = {
        apiServer: mockedApiServer,
        appConfig: mockedAppConfig,
        request: defaultMockedRequest,
    } as RequestContext;
    const mockedRequestHandlers = new Map<string, RequestHandler>();
    const mockedWriteBadRequest = writeBadRequest as jest.Mock;
    const mockedWriteMethodNotAllowed = writeMethodNotAllowed as jest.Mock;
    const mockedWriteNotFound = writeNotFound as jest.Mock;
    const mockedBuildJsonResponseHeaders = buildJsonResponseHeaders as jest.Mock;

    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe('handleRequest', () => {
        it('responds "bad request" when method is undefined', () => {
            handleRequest(defaultMockedContext, mockedResponse, mockedRequestHandlers);

            expect(mockedWriteBadRequest).toHaveBeenCalledTimes(1);
        });
        it('responds "method not allowed" when method is unsupported', () => {
            const mockedContext = { ...defaultMockedContext, request: { method: 'HEAD', ...defaultMockedRequest } } as RequestContext;

            handleRequest(mockedContext, mockedResponse, mockedRequestHandlers);

            expect(mockedWriteMethodNotAllowed).toHaveBeenCalledTimes(1);
        });
        it('responds "not found" when request doesn\'t have url', () => {
            const mockedContext = { ...defaultMockedContext, request: { method: 'GET', ...defaultMockedRequest } } as RequestContext;

            handleRequest(mockedContext, mockedResponse, mockedRequestHandlers);

            expect(mockedWriteNotFound).toHaveBeenCalledTimes(1);
        });
        it('responds "not found" when url doesn\'t match handlers', () => {
            const mockedContext = { ...defaultMockedContext, request: { method: 'GET', url: '/not-found', ...defaultMockedRequest } } as RequestContext;

            handleRequest(mockedContext, mockedResponse, mockedRequestHandlers);

            expect(mockedWriteNotFound).toHaveBeenCalledTimes(1);
        });
    });

    describe('handleRequestEnd', () => {
        it.each([['GET'], ['POST'], ['DELETE']])(
            'responds "method not allowed" when method %s is called but the handler doesn\'t support it',
            async (method) => {
                const mockedContext = { ...defaultMockedContext, request: { method, url: '/path', ...defaultMockedRequest } } as RequestContext;
                const mockedResponse = {} as ServerResponse;
                const mockedRequestHandler = {} as RequestHandler;

                await handleRequestEnd(mockedContext, mockedResponse, mockedRequestHandler);

                expect(mockedWriteMethodNotAllowed).toHaveBeenCalledTimes(1);
            }
        );
        it('responds "ok" when GET method goes well', async () => {
            const mockedContext = { ...defaultMockedContext, request: { method: 'GET', url: '/path', ...defaultMockedRequest } } as RequestContext;
            const mockedResponse = {
                writeHead: jest.fn(),
                write: jest.fn(),
                end: jest.fn(),
            } as unknown as ServerResponse;
            const mockedRequestHandler = {
                get: jest.fn().mockReturnValue({ body: { result: 'ok' } }),
            } as unknown as RequestHandler;
            mockedBuildJsonResponseHeaders.mockReturnValue({ dummy: '1' });

            await handleRequestEnd(mockedContext, mockedResponse, mockedRequestHandler);

            expect(mockedResponse.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
            expect(mockedResponse.write).toHaveBeenCalledWith('{"result":"ok"}');
            expect(mockedResponse.end).toHaveBeenCalledTimes(1);
        });
    });
});
