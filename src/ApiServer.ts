import { createServer, IncomingMessage, Server as HttpServer, ServerResponse } from 'http';
import { DEFAULT_API_PORT } from './const';
import { defaultRequestHandlers } from './handlers/defaultRequestHandlers';
import { AnyRequestHandler, AppConfig, RequestContext, Storage, ApiServerConfig, VideoMeta } from './types';
import { handleRequest, parseArgv } from './utils/ApiServerUtils';
import { getDefaultAppConfigPath, loadAppConfig, saveAppConfig } from './utils/AppConfigUtils';
import { getLocalIpv4Addresses } from './utils/NetworkUtils';
import { initializeWorkers, reinstantiateWorkers, stopWorkers } from './videos/FFmpegWorkersManager';
import { useMetaManager } from './videos/MetaManager';
import { useStorageManager } from './videos/StorageManager';
import { useVideoCollection } from './videos/VideoCollection';

export default class ApiServer {
    private port: number;
    private appConfigPath: string;
    private appConfig: AppConfig;
    private httpServer: HttpServer;
    private requestHandlers = new Map<string, AnyRequestHandler>();

    public constructor(apiServerConfig?: ApiServerConfig, requestHandlers: AnyRequestHandler[] = defaultRequestHandlers) {
        const config = apiServerConfig ?? parseArgv();

        this.port = config.port ?? DEFAULT_API_PORT;
        this.appConfigPath = config.appConfig ?? getDefaultAppConfigPath();
        this.appConfig = loadAppConfig(this.appConfigPath);
        initializeWorkers(this.appConfig.ffmpeg);
        this.updateStorages([], this.appConfig.storages);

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
        const currentStorages = this.appConfig.storages;
        this.updateStorages(currentStorages, updatedAppConfig.storages);
        if (this.appConfig.ffmpeg !== updatedAppConfig.ffmpeg) {
            reinstantiateWorkers(updatedAppConfig.ffmpeg);
        }
        this.appConfig = updatedAppConfig;
        saveAppConfig(this.appConfigPath, updatedAppConfig);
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
            this.httpServer.listen(this.port, () => {
                this.httpServer.off('error', handleError);
                resolve(this);
            });
        });
    }

    private createStorageListener(): (added: Set<string>, removed: Set<string>) => Promise<void> {
        const metaManager = useMetaManager();
        const videoCollection = useVideoCollection();
        return (added, removed) => {
            const promises: Promise<VideoMeta>[] = [];
            removed.forEach((path) => {
                videoCollection.remove(path);
            });
            added.forEach((path) => {
                videoCollection.add(path);
                // try updating meta
                promises.push(metaManager.get(path));
            });
            return Promise.all(promises) as unknown as Promise<void>;
        };
    }

    private updateStorages(current: Storage[], updated: Storage[]) {
        const storageManager = useStorageManager();

        const currentMap = current.reduce((map, curr) => {
            map.set(curr.path, curr);
            return map;
        }, new Map<string, Storage>());
        const updatedMap = updated.reduce((map, curr) => {
            map.set(curr.path, curr);
            return map;
        }, new Map<string, Storage>());

        // check removed or disabled
        currentMap.forEach((currentStorage, path) => {
            if (currentStorage.enabled && !updatedMap.get(path)?.enabled) {
                storageManager.remove(path);
            }
        });

        // check added or enabled
        updatedMap.forEach((updatedStorage, path) => {
            if (updatedStorage.enabled && !currentMap.get(path)?.enabled) {
                storageManager.add(path, this.createStorageListener());
            }
        });
    }

    public close(): ApiServer {
        useStorageManager().stopAllMonitors();
        stopWorkers();
        this.httpServer.close();
        return this;
    }
}
