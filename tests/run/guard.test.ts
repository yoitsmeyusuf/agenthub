import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { insideAgent } from '../../src/run/guard.js';
import { runAgent, startBackground } from '../../src/run/run.js';
import { registerRunCommands } from '../../src/commands/run.js';

vi.mock('../../src/run/run.js', () => ({
  runAgent: vi.fn(),
  startBackground: vi.fn(),
}));

const originalEnv = { ...process.env };
const originalExitCode = process.exitCode;

afterEach(() => {
  process.env = { ...originalEnv };
  process.exitCode = originalExitCode;
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('insideAgent', () => {
  it('detects AGENTHUB_RUN_ID from the supplied environment', () => {
    expect(insideAgent({ env: { AGENTHUB_RUN_ID: 'run_parent' }, ancestors: () => [] }))
      .toBe('AGENTHUB_RUN_ID set');
  });

  it('detects opencode in the ancestor chain before any claude ancestor', () => {
    expect(insideAgent({ env: {}, ancestors: () => ['bash', 'opencode', 'claude'] }))
      .toBe('opencode ancestor (pid 2)');
  });

  it('allows the chain when claude is encountered before opencode', () => {
    expect(insideAgent({ env: {}, ancestors: () => ['bash', 'claude', 'opencode'] })).toBeUndefined();
  });

  it('recognizes agy when a node or bun wrapper script is the ancestor command', () => {
    expect(insideAgent({ env: {}, ancestors: () => ['bash', 'node /opt/tools/agy-wrapper.js --serve'] }))
      .toBe('agy ancestor (pid 2)');
  });

  it('does not block when nested runs are explicitly allowed', () => {
    expect(insideAgent({
      env: { AGENTHUB_ALLOW_NESTED: '1', AGENTHUB_RUN_ID: 'run_parent' },
      ancestors: () => ['bash', 'opencode'],
    })).toBeUndefined();
  });
});

describe('agenthub run guard', () => {
  it('blocks nested run calls and exits with status 2', async () => {
    process.env.AGENTHUB_RUN_ID = 'run_parent';
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const program = new Command();
    registerRunCommands(program);

    await program.parseAsync(['node', 'agenthub', 'run', 'agy:flash', 'task']);

    expect(error).toHaveBeenCalledWith(
      'agenthub: alt ajan içinden agenthub run çağrılamaz (AGENTHUB_RUN_ID set). Ekipteysen ask_agent kullan.',
    );
    expect(process.exitCode).toBe(2);
    expect(runAgent).not.toHaveBeenCalled();
    expect(startBackground).not.toHaveBeenCalled();
  });

  it('allows nested run calls with AGENTHUB_ALLOW_NESTED=1', async () => {
    process.env.AGENTHUB_ALLOW_NESTED = '1';
    vi.mocked(runAgent).mockResolvedValue({ output: 'ok', exitCode: 0, runId: 'run_test' } as never);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const program = new Command();
    registerRunCommands(program);

    await program.parseAsync(['node', 'agenthub', 'run', 'agy:flash', 'task']);

    expect(error).not.toHaveBeenCalled();
    expect(runAgent).toHaveBeenCalledOnce();
  });

  it('skips the guard for the internal --_runId invocation', async () => {
    process.env.AGENTHUB_RUN_ID = 'run_parent';
    vi.mocked(runAgent).mockResolvedValue({ output: 'ok', exitCode: 0, runId: 'run_internal' } as never);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const program = new Command();
    registerRunCommands(program);

    await program.parseAsync(['node', 'agenthub', 'run', 'agy:flash', 'task', '--_runId', 'run_internal']);

    expect(error).not.toHaveBeenCalled();
    expect(runAgent).toHaveBeenCalledOnce();
    expect(vi.mocked(runAgent).mock.calls[0]![0]).toMatchObject({ runId: 'run_internal' });
  });
});
