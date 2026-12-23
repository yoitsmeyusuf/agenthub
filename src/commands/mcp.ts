import type { Command } from 'commander';
import { serveStdio } from '../team/mcp.js';

export function registerMcpCommand(program: Command): void {
  program
    .command('mcp')
    .description('Run the agenthub team MCP broker on stdio')
    .action(() => {
      serveStdio(process.stdin, process.stdout);
    });
}
