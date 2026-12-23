#!/usr/bin/env node
import { Command } from 'commander';
import { createRequire } from 'node:module';
import { registerAgentCommands } from './commands/agent.js';
import { registerRunCommands } from './commands/run.js';
import { registerShowCommand } from './commands/show.js';
import { registerLogCommand } from './commands/log.js';
import { registerWatchCommand } from './commands/watch.js';
import { registerTmuxCommand } from './commands/tmux.js';
import { registerSyncCommand } from './commands/sync.js';
import { registerMcpCommand } from './commands/mcp.js';
import { registerTeamCommands } from './commands/team.js';
import { registerSetupCommand } from './commands/setup.js';

const pkg = createRequire(import.meta.url)('../package.json') as { version: string };

export function buildProgram(): Command {
  const program = new Command();
  program
    .name('agenthub')
    .description('Claude Code, OpenCode ve agy etkinliğini tek yerde göster ve ajanları çağır')
    .version(pkg.version);
  registerAgentCommands(program);
  registerRunCommands(program);
  registerShowCommand(program);
  registerLogCommand(program);
  registerWatchCommand(program);
  registerSyncCommand(program);
  registerTmuxCommand(program);
  registerMcpCommand(program);
  registerTeamCommands(program);
  registerSetupCommand(program);
  return program;
}

buildProgram().parseAsync(process.argv);
