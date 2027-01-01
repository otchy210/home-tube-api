import { createServer, IncomingMessage, Server as HttpServer, ServerResponse } from 'http';
import { DEFAULT_API_PORT } from './const';
import { defaultRequestHandlers } from './handlers/defaultRequestHandlers';
import { AnyRequestHandler, AppConfig, RequestContext, ApiServerConfig } from './types';
import { handleRequest, parseArgv } from './utils/ApiServerUtils';
import { getDefaultAppConfigPath, loadAppConfig, saveAppConfig } from './utils/AppConfigUtils';
import { getLocalIpv4Addresses } from './utils/NetworkUtils';
import { initializeWorkers, reinstantiateWorkers, stopWorkers } from './videos/FFmpegWorkersManager';
import { useStorageManager } from './videos/StorageManager';

export default class ApiServer {
    public static readonly videoKeyVersion = 1;
    private port: number;
    private host?: string;
    private appConfigPath: string;
    private appConfig: AppConfig;
    private httpServer: HttpServer;
    private requestHandlers = new Map<string, AnyRequestHandler>();

    public constructor(apiServerConfig?: ApiServerConfig, requestHandlers: AnyRequestHandler[] = defaultRequestHandlers) {
        const config = apiServerConfig ?? parseArgv();

        this.host = config.host;
        this.port = config.port ?? DEFAULT_API_PORT;
        this.appConfigPath = config.appConfig ?? getDefaultAppConfigPath();
        this.appConfig = loadAppConfig(this.appConfigPath);
        initializeWorkers(this.appConfig.ffmpeg);
        useStorageManager().configure(this.appConfig);

        requestHandlers.forEach((requestHandler) => {
            const { path } = requestHandler;
            if (this.requestHandlers.has(path)) {
                throw new Error(`Request path has been registered: ${path}`);
            }
            this.requestHandlers.set(path, requestHandler);
        });

        this.httpServer = createServer((request: IncomingMessage, response: ServerResponse): void => {
            const context = {
                apiServer: this,
                appConfig: this.appConfig,
                request,
            } as RequestContext;
            handleRequest(context, response, this.requestHandlers);
        });
    }

    public showInitialMessages() {
        console.log('==== HomeTube API Server =======================================');
        console.log('ApiServer running on:');
        getLocalIpv4Addresses().forEach((ipv4) => {
            const host = ipv4 === '127.0.0.1' ? 'localhost' : ipv4;
            console.log(`    http://${host}:${this.port}`);
        });
        console.log(`appConfigPath: ${this.appConfigPath}`);
        console.log('Press Ctrl+C to stop the server');
        console.log('================================================================');
    }

    public getPort(): number {
        return this.port;
    }

    public getAppConfigPath(): string {
        return this.appConfigPath;
    }

    public saveAppConfig(updatedAppConfig: AppConfig): AppConfig {
        saveAppConfig(this.appConfigPath, updatedAppConfig);
        if (this.appConfig.ffmpeg !== updatedAppConfig.ffmpeg) {
            reinstantiateWorkers(updatedAppConfig.ffmpeg);
        }
        this.appConfig = updatedAppConfig;
        useStorageManager().configure(updatedAppConfig);
        return updatedAppConfig;
    }

    public getHttpServer(): HttpServer {
        return this.httpServer;
    }

    public start(): Promise<ApiServer> {
        return new Promise((resolve, reject) => {
            const handleError = (error: Error) => {
                reject(error);
            };
            this.httpServer.once('error', handleError);
            this.httpServer.listen({ port: this.port, host: this.host }, () => {
                this.httpServer.off('error', handleError);
                resolve(this);
            });
        });
    }

    public rescan(): Promise<void> {
        return useStorageManager().rescan();
    }

    public close(): ApiServer {
        useStorageManager().stopAllMonitors();
        stopWorkers();
        this.httpServer.close();
        return this;
    }
}
