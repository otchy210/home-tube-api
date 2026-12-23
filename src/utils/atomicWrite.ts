import { randomUUID } from 'crypto';
import { lstatSync, renameSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';

// Create the replacement on the same volume. A short write must never truncate the live JSON file.
export const writeJson = (file: string, value: unknown): void => {
    const current = lstatSync(file, { throwIfNoEntry: false });
    if (current && !current.isFile()) {
        throw new Error('Expected a regular metadata file');
    }
    const temp = join(dirname(file), `.${randomUUID()}.tmp`);
    try {
        writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: current?.mode, flush: true });
        renameSync(temp, file);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
            rmSync(temp, { force: true });
        }
        throw error;
    }
};
