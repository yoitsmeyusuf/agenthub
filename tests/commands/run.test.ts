import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { registerRunCommands } from '../../src/commands/run.js';
import { runAgent } from '../../src/run/run.js';

vi.mock('../../src/run/run.js', () => ({
  runAgent: vi.fn(async () => ({ runId: 'run_mock', exitCode: 0, output: '' })),
  startBackground: vi.fn(() => ({ runId: 'run_mock', exitCode: 0, output: 'run_mock' })),
}));

const savedExitCode = process.exitCode;

beforeEach(() => {
  process.exitCode = undefined;
  vi.mocked(runAgent).mockClear();
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = savedExitCode;
});

describe('run command --file parsing', () => {
  it('does not consume <task> when --file precedes it', async () => {
    const program = new Command();
    registerRunCommands(program);
    await program.parseAsync([
      'node', 'agenthub', 'run', 'opencode:plan', '--file', 'src/cli.ts', 'review this',
    ]);

    expect(process.exitCode).not.toBe(2);
    expect(runAgent).toHaveBeenCalledTimes(1);
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({
      agent: 'opencode:plan',
      task: 'review this',
      files: ['src/cli.ts'],
    }));
  });

  it('collects multiple --file flags before <task>', async () => {
    const program = new Command();
    registerRunCommands(program);
    await program.parseAsync([
      'node', 'agenthub', 'run', 'opencode:plan', '--file', 'a.ts', '--file', 'b.ts', 'review both',
    ]);

    expect(process.exitCode).not.toBe(2);
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({
      agent: 'opencode:plan',
      task: 'review both',
      files: ['a.ts', 'b.ts'],
    }));
  });

  it('still accepts --file after <task>', async () => {
    const program = new Command();
    registerRunCommands(program);
    await program.parseAsync([
      'node', 'agenthub', 'run', 'opencode:plan', 'review this', '--file', 'src/cli.ts',
    ]);

    expect(process.exitCode).not.toBe(2);
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({
      agent: 'opencode:plan',
      task: 'review this',
      files: ['src/cli.ts'],
    }));
  });
});
