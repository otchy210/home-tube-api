// Private entry point for the synchronous migration CLI. The parent supplies
// only a new path in its own staging area, never a destination in the library.
import { constants, copyFileSync } from 'node:fs';
import { extname } from 'node:path';
import { InvalidFileError, UnsupportedFeatureError, UnsupportedFormatError } from 'music-metadata';
import { UnsupportedMovieError, writeMovie } from './movie.ts';
import { UnsupportedWebmError, writeWebm } from './webm.ts';

async function edit(input: string, output: string, id: string, previous?: string) {
    if (extname(input).toLowerCase() === '.webm') {
        copyFileSync(input, output, constants.COPYFILE_EXCL);
        await writeWebm(output, id, previous);
    } else {
        await writeMovie(input, output, id, previous);
    }
}

const [, , input, output, id, previous] = process.argv;
edit(input, output, id, previous).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const unsupported =
        error instanceof UnsupportedMovieError ||
        error instanceof UnsupportedWebmError ||
        error instanceof InvalidFileError ||
        error instanceof UnsupportedFormatError ||
        error instanceof UnsupportedFeatureError;
    // Send a hold reason separately from Node's warnings on stderr.
    if (unsupported) process.stdout.write(message);
    else console.error(message);
    process.exitCode = unsupported ? 2 : 1;
});
