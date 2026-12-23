import type { Command } from 'commander';
import { runAgent, startBackground, type RunOptions } from '../run/run.js';
import { registerStatusCommand } from './status.js';
import { registerResultCommand } from './result.js';

export function registerRunCommands(program: Command): void {
  program
    .command('run')
    .argument('<agent>', 'agent name')
    .argument('<task>', 'task')
    .option('--read-only', 'force read-only mode')
    .option('--continue <runId>', 'continue a previous run')
    .option('--bg', 'run in background')
    .option('--file <file>', 'append file contents (repeatable)', (value: string, previous: string[] = []) => [...previous, value])
    .option('--timeout <ms>', 'timeout in milliseconds')
    .option('--team <name>', 'join or create a team instance')
    .option('--team-new', 'force creation of a new team instance')
    .option('--team-id <id>', 'join an existing team instance')
    .option('--role <text>', 'role in the team')
    .option('--parent-run <runId>', 'parent run for ask_agent')
    .option('--depth <n>', 'ask_agent nesting depth')
    .option('--managed <agent>', 'agent the team may ask_agent (repeatable)', (value: string, previous: string[] = []) => [...previous, value])
    .option('--max-depth <n>', 'max ask_agent depth for this team member')
    .option('--_runId <runId>', 'internal background run id', '')
    .action(async (agentName: string, task: string, opts: any) => {
      const options: RunOptions = {
        agent: agentName,
        task,
        cwd: process.cwd(),
        readOnly: opts.readOnly,
        continueOf: opts.continue,
        background: opts.bg,
        files: opts.file,
        timeoutMs: opts.timeout ? Number(opts.timeout) : undefined,
        team: opts.team,
        teamNew: opts.teamNew,
        teamId: opts.teamId,
        role: opts.role,
        parentRun: opts.parentRun,
        depth: opts.depth !== undefined ? Number(opts.depth) : undefined,
        managed: opts.managed,
        maxDepth: opts.maxDepth !== undefined ? Number(opts.maxDepth) : undefined,
      };
      const result = opts.bg && !opts._runId
        ? startBackground(options)
        : await runAgent({ ...options, runId: opts._runId || undefined });
      process.stdout.write(result.output.endsWith('\n') ? result.output : result.output + '\n');
      process.exitCode = result.exitCode;
    });

  registerStatusCommand(program);
  registerResultCommand(program);
}
