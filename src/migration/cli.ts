import { parseArgs } from 'node:util';
import { runMigration } from './run';

export const usage = `home-tube-migrate ROOT [--dry-run | --apply --backup DIR] [--register FILE | --split FILE]
home-tube-migrate ROOT (--resume | --rollback) --backup DIR
Optional: --config PATH --ffmpeg PATH

The default is a read-only plan. Use the exact root-relative path for FILE.
Stop HomeTube and all other writers before making changes.
Keep the backup outside every watched root. See MIGRATION.md.`;

export const main = (argv: string[]) => {
    const { values, positionals, tokens } = parseArgs({
        args: argv,
        allowPositionals: true,
        tokens: true,
        options: {
            help: { type: 'boolean', short: 'h' },
            'dry-run': { type: 'boolean' },
            apply: { type: 'boolean' },
            resume: { type: 'boolean' },
            rollback: { type: 'boolean' },
            backup: { type: 'string' },
            register: { type: 'string' },
            split: { type: 'string' },
            config: { type: 'string' },
            ffmpeg: { type: 'string' },
        },
    });
    if (values.help) return usage;
    const names = tokens.filter((t) => t.kind === 'option').map((t) => t.name);
    if (
        positionals.length !== 1 ||
        !positionals[0] ||
        names.length !== new Set(names).size ||
        Object.values(values).includes('') ||
        [values['dry-run'], values.apply, values.resume, values.rollback].filter(Boolean).length > 1
    )
        throw new Error(usage);
    const mode = values.apply ? 'apply' : values.resume ? 'resume' : values.rollback ? 'rollback' : 'check';
    if (mode !== 'check' && !values.backup) throw new Error('Specify --backup DIR');
    const result = runMigration({
        root: positionals[0],
        mode,
        backup: values.backup,
        register: values.register,
        split: values.split,
        config: values.config,
        ffmpeg: values.ffmpeg,
    });
    if (mode === 'apply' && (values.register || values.split) && (!('completed' in result) || !result.completed))
        throw new Error('Selected video was held: ' + JSON.stringify(result));
    return JSON.stringify(result, null, 2);
};
