import { join } from 'node:path';
import type { Command } from 'commander';
import { syncClaudeMd } from '../agents/claudemd.js';

interface SyncCommandOptions {
  project?: string;
}

/** Registers the `agenthub sync-claude-md` command. */
export function registerSyncCommand(program: Command): void {
  program
    .command('sync-claude-md')
    .description('Regenerate the automatic agenthub agents block in CLAUDE.md')
    .option('--project <dir>', 'Project directory containing CLAUDE.md', process.cwd())
    .action((opts: SyncCommandOptions) => {
      try {
        const project = opts.project ?? process.cwd();
        const changed = syncClaudeMd(project);
        const target = join(project, 'CLAUDE.md');
        console.log(changed ? `Updated ${target}.` : `${target} is already up to date.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`Error: ${msg}`);
        process.exitCode = 2;
      }
    });
}
