import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';

export interface SetupOptions {
  remove?: boolean;
  dryRun?: boolean;
}

export type SetupSpawnSync = (
  command: string,
  args: readonly string[],
  options: { cwd?: string; encoding: 'utf8' },
) => {
  status: number | null;
  stdout?: string | Buffer | null;
  stderr?: string | Buffer | null;
  error?: Error;
};

export interface SetupDeps {
  spawnSync?: SetupSpawnSync;
  cwd?: () => string;
  execPath?: string;
  cliPath?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

/** Resolves the absolute path to the built `dist/cli.js` entry point. */
export function defaultCliPath(): string {
  return resolve(fileURLToPath(new URL('../../dist/cli.js', import.meta.url)));
}

/** Builds the argv array for `agy mcp add` (agy syntax: `agy mcp add [flags] <name> <command> [args...]`). */
export function agyAddArgs(execPath = process.execPath, cliPath = defaultCliPath()): string[] {
  return ['mcp', 'add', 'agenthub', execPath, resolve(cliPath), 'mcp'];
}

/** Builds the argv array for `agy mcp remove`. */
export function agyRemoveArgs(): string[] {
  return ['mcp', 'remove', 'agenthub'];
}

/** Builds the argv array for `opencode mcp add`. */
export function opencodeAddArgs(execPath = process.execPath, cliPath = defaultCliPath()): string[] {
  return ['mcp', 'add', 'agenthub', '--', execPath, resolve(cliPath), 'mcp'];
}

function quoteArg(arg: string): string {
  if (arg === '') return '""';
  if (/[\s"'\\$`!*?()[\]{}|&;<>]/.test(arg)) {
    return JSON.stringify(arg);
  }
  return arg;
}

/** Formats a command and argv array as a readable shell line for logging / `--dry-run`. */
export function formatCommand(command: string, args: readonly string[]): string {
  return [command, ...args].map(quoteArg).join(' ');
}

function textOf(value: string | Buffer | null | undefined): string {
  if (value == null) return '';
  return typeof value === 'string' ? value : value.toString('utf8');
}

function isMissingBinaryError(err: Error | undefined): boolean {
  return Boolean(err && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isOurCommand(command: unknown, execPath: string, cliPath: string): boolean {
  return Array.isArray(command)
    && command.length === 3
    && command[0] === execPath
    && command[1] === cliPath
    && command[2] === 'mcp';
}

function agyAgenthubRow(stdout: string): string | undefined {
  const row = stdout.split(/\r?\n/).find((line) => /^\s*agenthub\s/m.test(line));
  return row?.replace(/^\s*agenthub\s+/, '').trim();
}

interface OpencodeConfigRead {
  exists: boolean;
  data?: Record<string, unknown>;
  parseError?: string;
}

function readOpencodeConfig(configPath: string): OpencodeConfigRead {
  if (!existsSync(configPath)) return { exists: false };
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return { exists: true, parseError: `${configPath} does not contain a JSON object` };
    }
    return { exists: true, data: parsed };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { exists: true, parseError: `failed to parse ${configPath}: ${msg}` };
  }
}

function hasOpencodeAgenthub(data: Record<string, unknown> | undefined): boolean {
  if (!data || !isRecord(data.mcp)) return false;
  if (!isRecord(data.mcp.servers)) return false;
  return Object.prototype.hasOwnProperty.call(data.mcp.servers, 'agenthub');
}

/** Registers or removes the global `agenthub` MCP server in `agy`. */
export function setupAgy(opts: SetupOptions = {}, deps: SetupDeps = {}): number {
  const run: SetupSpawnSync = deps.spawnSync ?? spawnSync;
  const execPath = deps.execPath ?? process.execPath;
  const cliPath = resolve(deps.cliPath ?? defaultCliPath());
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));

  if (opts.remove) {
    const args = agyRemoveArgs();
    if (opts.dryRun) {
      stdout(formatCommand('agy', args));
      return 0;
    }

    const list = run('agy', ['mcp', 'list'], { encoding: 'utf8' });
    if (isMissingBinaryError(list.error)) {
      stderr('agy not found in PATH');
      return 2;
    }
    if (list.error) {
      stderr(list.error.message);
      return 1;
    }
    if (list.status !== 0) {
      stderr(textOf(list.stderr).trim() || textOf(list.stdout).trim() || `agy mcp list exited with code ${list.status}`);
      return 1;
    }
    const rowCommand = agyAgenthubRow(textOf(list.stdout));
    if (rowCommand === undefined) {
      stdout('not registered');
      return 0;
    }
    if (rowCommand !== formatCommand(execPath, [cliPath, 'mcp'])) {
      stdout('not created by agenthub setup; left unchanged');
      return 0;
    }

    stdout(formatCommand('agy', args));
    const res = run('agy', args, { encoding: 'utf8' });
    if (isMissingBinaryError(res.error)) {
      stderr('agy not found in PATH');
      return 2;
    }
    if (res.error) {
      stderr(res.error.message);
      return 1;
    }
    if (res.status !== 0) {
      const msg = textOf(res.stderr).trim() || textOf(res.stdout).trim() || `agy mcp remove exited with code ${res.status}`;
      stderr(msg);
      return 1;
    }
    const out = textOf(res.stdout).trim();
    if (out) stdout(out);
    return 0;
  }

  const addArgs = agyAddArgs(execPath, cliPath);
  if (opts.dryRun) {
    stdout(formatCommand('agy', addArgs));
    return 0;
  }

  const list = run('agy', ['mcp', 'list'], { encoding: 'utf8' });
  if (isMissingBinaryError(list.error)) {
    stderr('agy not found in PATH');
    return 2;
  }
  if (list.error) {
    stderr(list.error.message);
    return 1;
  }
  if (list.status !== 0) {
    stderr(textOf(list.stderr).trim() || textOf(list.stdout).trim() || `agy mcp list exited with code ${list.status}`);
    return 1;
  }
  if (agyAgenthubRow(textOf(list.stdout)) !== undefined) {
    stdout('already registered');
    return 0;
  }

  stdout(formatCommand('agy', addArgs));
  const res = run('agy', addArgs, { encoding: 'utf8' });
  if (isMissingBinaryError(res.error)) {
    stderr('agy not found in PATH');
    return 2;
  }
  if (res.error) {
    stderr(res.error.message);
    return 1;
  }
  if (res.status !== 0) {
    const msg = textOf(res.stderr).trim() || textOf(res.stdout).trim() || `agy mcp add exited with code ${res.status}`;
    stderr(msg);
    return 1;
  }
  const out = textOf(res.stdout).trim();
  if (out) stdout(out);
  return 0;
}

/** Registers or removes the project-level `agenthub` MCP server in `opencode.json`. */
export function setupOpencode(opts: SetupOptions = {}, deps: SetupDeps = {}): number {
  const run: SetupSpawnSync = deps.spawnSync ?? spawnSync;
  const cwd = deps.cwd ? deps.cwd() : process.cwd();
  const execPath = deps.execPath ?? process.execPath;
  const cliPath = resolve(deps.cliPath ?? defaultCliPath());
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const configPath = join(cwd, 'opencode.json');

  if (opts.remove) {
    if (opts.dryRun) {
      stdout(`Would remove mcp.servers.agenthub from ${configPath}`);
      return 0;
    }

    const cfg = readOpencodeConfig(configPath);
    if (!cfg.exists) {
      stdout('not registered');
      return 0;
    }
    if (cfg.parseError) {
      stderr(cfg.parseError);
      return 2;
    }
    if (!hasOpencodeAgenthub(cfg.data)) {
      stdout('not registered');
      return 0;
    }

    const mcp = cfg.data!.mcp as Record<string, unknown>;
    const servers = { ...(mcp.servers as Record<string, unknown>) };
    if (!isOurCommand(isRecord(servers.agenthub) ? servers.agenthub.command : undefined, execPath, cliPath)) {
      stdout('not created by agenthub setup; left unchanged');
      return 0;
    }

    delete servers.agenthub;
    const next: Record<string, unknown> = { ...cfg.data! };
    const nextMcp: Record<string, unknown> = { ...mcp };
    if (Object.keys(servers).length > 0) nextMcp.servers = servers;
    else delete nextMcp.servers;
    if (Object.keys(nextMcp).length > 0) next.mcp = nextMcp;
    else delete next.mcp;

    if (Object.keys(next).length === 0) unlinkSync(configPath);
    else writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    stdout(`Removed mcp.servers.agenthub from ${configPath}`);
    return 0;
  }

  const addArgs = opencodeAddArgs(execPath, cliPath);
  if (opts.dryRun) {
    stdout(formatCommand('opencode', addArgs));
    return 0;
  }

  const cfg = readOpencodeConfig(configPath);
  if (cfg.exists && cfg.parseError) {
    stderr(cfg.parseError);
    return 2;
  }
  if (hasOpencodeAgenthub(cfg.data)) {
    stdout('already registered');
    return 0;
  }

  stdout(formatCommand('opencode', addArgs));
  const res = run('opencode', addArgs, { cwd, encoding: 'utf8' });
  if (isMissingBinaryError(res.error)) {
    stderr('opencode not found in PATH');
    return 2;
  }
  if (res.error) {
    stderr(res.error.message);
    return 1;
  }
  if (res.status !== 0) {
    const msg = textOf(res.stderr).trim() || textOf(res.stdout).trim() || `opencode mcp add exited with code ${res.status}`;
    stderr(msg);
    return 1;
  }
  const out = textOf(res.stdout).trim();
  if (out) stdout(out);
  return 0;
}

/** Registers `agenthub setup <agy|opencode>` subcommands on the Commander program. */
export function registerSetupCommand(program: Command, deps: SetupDeps = {}): void {
  const setup = program
    .command('setup')
    .description('Configure agenthub MCP integration for external agent CLIs');

  setup
    .command('agy')
    .description('Register (or remove) the agenthub MCP server globally in agy')
    .option('--remove', 'Remove the agenthub MCP server from agy')
    .option('--dry-run', 'Print what would run without executing it')
    .action((opts: SetupOptions) => {
      const code = setupAgy(opts, deps);
      if (code !== 0) process.exitCode = code;
    });

  setup
    .command('opencode')
    .description('Register (or remove) the agenthub MCP server in the current project opencode.json')
    .option('--remove', 'Remove mcp.servers.agenthub from opencode.json')
    .option('--dry-run', 'Print what would run without executing it')
    .action((opts: SetupOptions) => {
      const code = setupOpencode(opts, deps);
      if (code !== 0) process.exitCode = code;
    });
}
