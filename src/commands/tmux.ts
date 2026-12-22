import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';
import type { Command } from 'commander';

export const MISSING_TMUX_MESSAGE =
  "tmux bulunamadı; 'agenthub watch' komutunu ayrı bir terminalde çalıştırabilirsin";

export const TMUX_HINTS_RIGHT =
  'C-b ←/→ panel · C-b z büyüt · C-b [ kaydır (q çık) · C-b d ayrıl · agenthub log: geçmiş';

export interface TmuxOptions {
  session: string;
  cwd: string;
  claudeArgs: string[];
  hints: boolean;
  watchPercent: number;
  agenthubBin: string;
  inTmux?: boolean;
}

export type SpawnSyncLike = (
  command: string,
  args: readonly string[],
  options: { stdio: 'ignore' | 'inherit' },
) => { status: number | null; error?: Error };

export interface TmuxDeps {
  spawnSync?: SpawnSyncLike;
  cwd?: () => string;
  inTmux?: () => boolean;
  agenthubBin?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

/**
 * Derive the tmux session name for a working directory.
 */
export function tmuxSessionName(cwd: string): string {
  const base = basename(cwd) || 'root';
  return `agenthub-${base.replace(/[^A-Za-z0-9]/g, '-')}`;
}

/**
 * Build the tmux command to attach or switch to an existing session.
 */
export function attachCommand(session: string, inTmux = false): string[] {
  return [inTmux ? 'switch-client' : 'attach', '-t', session];
}

/**
 * Build the ordered list of tmux argv arrays for starting and attaching a workspace session.
 */
export function tmuxCommands(o: TmuxOptions): string[][] {
  const cmds: string[][] = [
    ['new-session', '-d', '-s', o.session, '-c', o.cwd, 'claude', ...o.claudeArgs],
    ['split-window', '-t', o.session, '-h', '-p', String(o.watchPercent), '-c', o.cwd, o.agenthubBin, 'watch'],
    ['select-pane', '-t', o.session, '-L'],
  ];

  if (o.hints) {
    cmds.push(
      ['set-option', '-t', o.session, 'status-position', 'bottom'],
      ['set-option', '-t', o.session, 'status-left', ''],
      ['set-option', '-t', o.session, 'status-right-length', '200'],
      ['set-option', '-t', o.session, 'status-right', TMUX_HINTS_RIGHT],
    );
  }

  cmds.push(attachCommand(o.session, Boolean(o.inTmux)));
  return cmds;
}

function quoteArg(arg: string): string {
  if (arg === '') return '""';
  if (/[\s"'\\$`!*?()[\]{}|&;<>]/.test(arg)) {
    return JSON.stringify(arg);
  }
  return arg;
}

/**
 * Format a tmux argv array as a shell-readable command line.
 */
export function formatTmuxCommand(args: readonly string[]): string {
  return `tmux ${args.map(quoteArg).join(' ')}`;
}

function isMissingBinaryError(err: Error | undefined): boolean {
  return Boolean(err && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT');
}

function runTmuxStep(
  run: SpawnSyncLike,
  args: readonly string[],
  stdio: 'ignore' | 'inherit',
  stderr: (line: string) => void,
): { ok: boolean; status: number | null } {
  const res = run('tmux', args, { stdio });
  if (isMissingBinaryError(res.error)) {
    stderr(MISSING_TMUX_MESSAGE);
    process.exitCode = 2;
    return { ok: false, status: res.status };
  }
  if (res.error) {
    stderr(res.error.message);
    process.exitCode = 1;
    return { ok: false, status: res.status };
  }
  return { ok: true, status: res.status };
}

/**
 * Register the default tmux launcher action and its flags on the root Commander program.
 */
export function registerTmuxCommand(program: Command, deps: TmuxDeps = {}): void {
  const run: SpawnSyncLike = deps.spawnSync ?? spawnSync;
  const getCwd = deps.cwd ?? (() => process.cwd());
  const isInTmux = deps.inTmux ?? (() => Boolean(process.env.TMUX));
  const agenthubBin = deps.agenthubBin ?? (process.env.AGENTHUB_BIN || 'agenthub');
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));

  program
    .enablePositionalOptions()
    .option('--no-hints', 'hide tmux shortcut hints in the status line')
    .option('--watch-percent <percent>', 'right watch pane width percentage', '35')
    .option('--dry-run', 'print tmux commands without executing them')
    .argument('[claudeArgs...]', 'arguments passed to claude after --')
    .action((claudeArgs: string[], opts: { hints: boolean; watchPercent: string; dryRun?: boolean }) => {
      const watchPercent = Number(opts.watchPercent);
      if (!Number.isInteger(watchPercent) || watchPercent < 1 || watchPercent > 99) {
        stderr(`invalid --watch-percent "${opts.watchPercent}": expected integer 1..99`);
        process.exitCode = 2;
        return;
      }

      const cwd = getCwd();
      const session = tmuxSessionName(cwd);
      const inTmux = isInTmux();
      const commands = tmuxCommands({
        session,
        cwd,
        claudeArgs,
        hints: opts.hints,
        watchPercent,
        agenthubBin,
        inTmux,
      });

      if (opts.dryRun) {
        for (const args of commands) {
          stdout(formatTmuxCommand(args));
        }
        return;
      }

      const check = runTmuxStep(run, ['has-session', '-t', session], 'ignore', stderr);
      if (!check.ok) return;

      const steps = check.status === 0 ? [attachCommand(session, inTmux)] : commands;
      for (const args of steps) {
        const step = runTmuxStep(run, args, 'inherit', stderr);
        if (!step.ok) return;
        if (typeof step.status === 'number' && step.status !== 0) {
          process.exitCode = step.status;
          return;
        }
      }
    });
}
