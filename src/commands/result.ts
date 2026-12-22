import { existsSync, readFileSync } from 'node:fs';
import type { Command } from 'commander';
import { readRuns } from '../run/store.js';

export function registerResultCommand(program: Command): void {
  program
    .command('result')
    .argument('<runId>', 'run id')
    .action((runId: string) => {
      const r = readRuns().find((x) => x.runId === runId);
      if (!r) {
        console.error(`unknown run "${runId}"`);
        process.exitCode = 2;
        return;
      }
      if (r.status === 'running') {
        console.error(`run ${runId} is still running`);
        process.exitCode = 1;
        return;
      }
      if (r.outputFile && existsSync(r.outputFile)) {
        process.stdout.write(readFileSync(r.outputFile, 'utf8'));
      } else if (r.error) {
        process.stdout.write(r.error + '\n');
      }
    });
}
