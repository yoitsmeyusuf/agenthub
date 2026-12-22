import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MISSING_TMUX_MESSAGE,
  TMUX_HINTS_RIGHT,
  registerTmuxCommand,
  tmuxCommands,
  tmuxSessionName,
  type SpawnSyncLike,
} from '../../src/commands/tmux.js';

let savedExitCode: number | string | undefined;

beforeEach(() => {
  savedExitCode = process.exitCode;
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = savedExitCode;
});

describe('tmuxSessionName', () => {
  it('sanitizes non-alphanumeric characters in cwd basename', () => {
    expect(tmuxSessionName('/home/win11/workspace/agenthub')).toBe('agenthub-agenthub');
    expect(tmuxSessionName('/tmp/my.app_v1')).toBe('agenthub-my-app-v1');
    expect(tmuxSessionName('/')).toBe('agenthub-root');
  });
});

describe('tmuxCommands', () => {
  it('builds the exact argv list when hints are enabled', () => {
    const cmds = tmuxCommands({
      session: 'agenthub-x',
      cwd: '/p',
      claudeArgs: ['--resume'],
      hints: true,
      watchPercent: 35,
      agenthubBin: 'agenthub',
    });

    expect(cmds).toEqual([
      ['new-session', '-d', '-s', 'agenthub-x', '-c', '/p', 'claude', '--resume'],
      ['split-window', '-t', 'agenthub-x', '-h', '-p', '35', '-c', '/p', 'agenthub', 'watch'],
      ['select-pane', '-t', 'agenthub-x', '-L'],
      ['set-option', '-t', 'agenthub-x', 'status-position', 'bottom'],
      ['set-option', '-t', 'agenthub-x', 'status-left', ''],
      ['set-option', '-t', 'agenthub-x', 'status-right-length', '200'],
      ['set-option', '-t', 'agenthub-x', 'status-right', TMUX_HINTS_RIGHT],
      ['attach', '-t', 'agenthub-x'],
    ]);
  });

  it('omits status bar hint options when hints is false', () => {
    const cmds = tmuxCommands({
      session: 'agenthub-x',
      cwd: '/p',
      claudeArgs: [],
      hints: false,
      watchPercent: 35,
      agenthubBin: 'agenthub',
    });

    expect(cmds.flat()).not.toContain('status-right');
    expect(cmds).toEqual([
      ['new-session', '-d', '-s', 'agenthub-x', '-c', '/p', 'claude'],
      ['split-window', '-t', 'agenthub-x', '-h', '-p', '35', '-c', '/p', 'agenthub', 'watch'],
      ['select-pane', '-t', 'agenthub-x', '-L'],
      ['attach', '-t', 'agenthub-x'],
    ]);
  });

  it('uses switch-client instead of attach when already inside tmux', () => {
    const cmds = tmuxCommands({
      session: 'agenthub-x',
      cwd: '/p',
      claudeArgs: [],
      hints: false,
      watchPercent: 40,
      agenthubBin: 'agenthub',
      inTmux: true,
    });

    expect(cmds.at(-1)).toEqual(['switch-client', '-t', 'agenthub-x']);
  });
});

describe('registerTmuxCommand', () => {
  function makeProgram(overrides: Parameters<typeof registerTmuxCommand>[1] = {}) {
    const program = new Command();
    program.exitOverride();
    const out: string[] = [];
    const err: string[] = [];
    const spawnSync = vi.fn<SpawnSyncLike>(() => ({ status: 1 }));
    registerTmuxCommand(program, {
      spawnSync,
      cwd: () => '/tmp/my.proj',
      inTmux: () => false,
      agenthubBin: 'agenthub',
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      ...overrides,
    });
    return { program, out, err, spawnSync };
  }

  it('prints commands without executing on --dry-run and passes args after -- to claude', async () => {
    const { program, out, err, spawnSync } = makeProgram();

    await program.parseAsync([
      'node',
      'agenthub',
      '--no-hints',
      '--watch-percent',
      '40',
      '--dry-run',
      '--',
      '--resume',
      '--model',
      'sonnet',
    ]);

    expect(spawnSync).not.toHaveBeenCalled();
    expect(err).toEqual([]);
    expect(out).toEqual([
      'tmux new-session -d -s agenthub-my-proj -c /tmp/my.proj claude --resume --model sonnet',
      'tmux split-window -t agenthub-my-proj -h -p 40 -c /tmp/my.proj agenthub watch',
      'tmux select-pane -t agenthub-my-proj -L',
      'tmux attach -t agenthub-my-proj',
    ]);
  });

  it('creates and attaches a new session when has-session returns non-zero', async () => {
    const spawnSync = vi.fn<SpawnSyncLike>((_cmd, args) => {
      if (args[0] === 'has-session') return { status: 1 };
      return { status: 0 };
    });
    const { program, err } = makeProgram({ spawnSync });

    await program.parseAsync(['node', 'agenthub', '--', '--resume']);

    expect(err).toEqual([]);
    expect(process.exitCode).toBeUndefined();
    expect(spawnSync.mock.calls.map((c) => c[1])).toEqual([
      ['has-session', '-t', 'agenthub-my-proj'],
      ['new-session', '-d', '-s', 'agenthub-my-proj', '-c', '/tmp/my.proj', 'claude', '--resume'],
      ['split-window', '-t', 'agenthub-my-proj', '-h', '-p', '35', '-c', '/tmp/my.proj', 'agenthub', 'watch'],
      ['select-pane', '-t', 'agenthub-my-proj', '-L'],
      ['set-option', '-t', 'agenthub-my-proj', 'status-position', 'bottom'],
      ['set-option', '-t', 'agenthub-my-proj', 'status-left', ''],
      ['set-option', '-t', 'agenthub-my-proj', 'status-right-length', '200'],
      ['set-option', '-t', 'agenthub-my-proj', 'status-right', TMUX_HINTS_RIGHT],
      ['attach', '-t', 'agenthub-my-proj'],
    ]);
  });

  it('attaches (or switches client) when session already exists', async () => {
    const spawnSync = vi.fn<SpawnSyncLike>(() => ({ status: 0 }));
    const { program } = makeProgram({ spawnSync, inTmux: () => true });

    await program.parseAsync(['node', 'agenthub']);

    expect(spawnSync.mock.calls.map((c) => c[1])).toEqual([
      ['has-session', '-t', 'agenthub-my-proj'],
      ['switch-client', '-t', 'agenthub-my-proj'],
    ]);
  });

  it('exits with code 2 and Turkish message when tmux binary is missing', async () => {
    const missing = Object.assign(new Error('spawnSync tmux ENOENT'), { code: 'ENOENT' });
    const spawnSync = vi.fn<SpawnSyncLike>(() => ({ status: null, error: missing }));
    const { program, err } = makeProgram({ spawnSync });

    await program.parseAsync(['node', 'agenthub']);

    expect(process.exitCode).toBe(2);
    expect(err).toEqual([MISSING_TMUX_MESSAGE]);
  });

  it('rejects invalid --watch-percent with exit code 2', async () => {
    const { program, err, spawnSync } = makeProgram();

    await program.parseAsync(['node', 'agenthub', '--watch-percent', '120']);

    expect(process.exitCode).toBe(2);
    expect(err[0]).toContain('--watch-percent');
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('still dispatches subcommands instead of the default tmux action', async () => {
    const { program, spawnSync } = makeProgram();
    const subAction = vi.fn();
    program.command('watch').option('--all-projects').action(subAction);

    await program.parseAsync(['node', 'agenthub', 'watch', '--all-projects']);

    expect(subAction).toHaveBeenCalledTimes(1);
    expect(spawnSync).not.toHaveBeenCalled();
  });
});
