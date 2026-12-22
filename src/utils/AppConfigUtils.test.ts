import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DEFAULT_APP_CONFIG, getDefaultAppConfigPath, loadAppConfig, saveAppConfig, validateAppConfig } from './AppConfigUtils';
import { TEST_CONFIG_PATH, TEST_CONFIG } from './TestConst';

describe('getDefaultAppConfigPath', () => {
    it('returns default file name', () => {
        expect(getDefaultAppConfigPath()).toMatch(/\.home-tube-config.json$/);
    });
});

describe('loadAppConfig', () => {
    it("returns default app config when config doesn't exist", () => {
        expect(loadAppConfig('dummy')).toStrictEqual(DEFAULT_APP_CONFIG);
    });

    it('loads app config file properly', () => {
        expect(loadAppConfig(TEST_CONFIG_PATH)).toStrictEqual(TEST_CONFIG);
    });
});

describe('validateAppConfig', () => {
    it('returns empty array when there are no validation errors', () => {
        expect(validateAppConfig({ storages: [] })).toStrictEqual([]);
    });

    it('skips existence check for disabled storages', () => {
        expect(
            validateAppConfig({
                storages: [{ path: './test/storage9', enabled: false }],
            })
        ).toStrictEqual([]);
    });

    it('returns proper error messages when there are validation errors', () => {
        expect(
            validateAppConfig({
                storages: [
                    { path: './test/storage1', enabled: true },
                    { path: './test/storage9', enabled: true },
                ],
                ffmpeg: '/dummy/path/ffmpeg',
            })
        ).toStrictEqual([
            { message: "Storage doesn't exist", source: './test/storage9' },
            { message: "ffmpeg command doesn't exist", source: '/dummy/path/ffmpeg' },
        ]);
    });
});

describe('saveAppConfig', () => {
    it('saves app config file properly', () => {
        const dir = mkdtempSync(join(tmpdir(), 'home-tube-config-'));
        try {
            const tmpConfig = join(dir, 'config.json');
            saveAppConfig(tmpConfig, TEST_CONFIG);
            expect(readFileSync(tmpConfig, 'utf8')).toBe(readFileSync(TEST_CONFIG_PATH, 'utf8'));
        } finally {
            rmSync(dir, { recursive: true });
        }
    });
});
