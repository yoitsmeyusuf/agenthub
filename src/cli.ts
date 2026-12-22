#!/usr/bin/env node
import { Command } from 'commander';
import { createRequire } from 'node:module';

const pkg = createRequire(import.meta.url)('../package.json') as { version: string };

export function buildProgram(): Command {
  const program = new Command();
  program
    .name('agenthub')
    .description('Claude Code, OpenCode ve agy etkinliğini tek yerde göster ve ajanları çağır')
    .version(pkg.version);
  // Subcommands are registered by later tasks (see src/commands/*).
  return program;
}

buildProgram().parseAsync(process.argv);
