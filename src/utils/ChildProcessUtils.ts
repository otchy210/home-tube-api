import { execFile } from 'child_process';
import { promisify } from 'util';

const run = promisify(execFile);

export const execFilePromise = async (file: string, args: string[], signal?: AbortSignal): Promise<void> => {
    await run(file, args, { signal });
};
