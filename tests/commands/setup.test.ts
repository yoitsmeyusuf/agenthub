import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agyAddArgs,
  agyRemoveArgs,
  defaultCliPath,
  opencodeAddArgs,
  registerSetupCommand,
  type SetupDeps,
  type SetupSpawnSync,
} from '../../src/commands/setup.js';

let savedExitCode: number | string | undefined;
let cwd: string;

beforeEach(() => {
  savedExitCode = process.exitCode;
  process.exitCode = undefined;
  cwd = mkdtempSync(join(tmpdir(), 'agenthub-setup-'));
});

afterEach(() => {
  process.exitCode = savedExitCode;
  rmSync(cwd, { recursive: true, force: true });
});

function makeProgram(overrides: SetupDeps = {}) {
  const program = new Command();
  program.exitOverride();
  const out: string[] = [];
  const err: string[] = [];
  const spawnSync = vi.fn<SetupSpawnSync>(() => ({ status: 0, stdout: '', stderr: '' }));
  registerSetupCommand(program, {
    spawnSync,
    cwd: () => cwd,
    execPath: '/usr/bin/node',
    cliPath: '/opt/agenthub/dist/cli.js',
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    ...overrides,
  });
  return { program, out, err, spawnSync };
}

describe('setup arg helpers', () => {
  it('resolves defaultCliPath to an absolute dist/cli.js path', () => {
    const p = defaultCliPath();
    expect(isAbsolute(p)).toBe(true);
    expect(p.endsWith(join('dist', 'cli.js'))).toBe(true);
  });

  it('builds exact argv arrays for agy and opencode', () => {
    expect(agyAddArgs('/usr/bin/node', '/opt/agenthub/dist/cli.js')).toEqual([
      'mcp',
      'add',
      'agenthub',
      '/usr/bin/node',
      '/opt/agenthub/dist/cli.js',
      'mcp',
    ]);
    expect(agyRemoveArgs()).toEqual(['mcp', 'remove', 'agenthub']);
    expect(opencodeAddArgs('/usr/bin/node', '/opt/agenthub/dist/cli.js')).toEqual([
      'mcp',
      'add',
      'agenthub',
      '--',
      '/usr/bin/node',
      '/opt/agenthub/dist/cli.js',
      'mcp',
    ]);
  });
});

describe('agenthub setup agy', () => {
  it('checks agy mcp list, prints command, and runs agy mcp add with exact argv', async () => {
    const spawnSync = vi.fn<SetupSpawnSync>((_cmd, args) => {
      if (args[1] === 'list') return { status: 0, stdout: 'No MCP servers registered\n' };
      return { status: 0, stdout: '' };
    });
    const { program, out, err } = makeProgram({ spawnSync });

    await program.parseAsync(['node', 'agenthub', 'setup', 'agy']);

    expect(process.exitCode).toBeUndefined();
    expect(err).toEqual([]);
    expect(out[0]).toBe('agy mcp add agenthub /usr/bin/node /opt/agenthub/dist/cli.js mcp');
    expect(spawnSync.mock.calls).toEqual([
      ['agy', ['mcp', 'list'], { encoding: 'utf8' }],
      [
        'agy',
        ['mcp', 'add', 'agenthub', '/usr/bin/node', '/opt/agenthub/dist/cli.js', 'mcp'],
        { encoding: 'utf8' },
      ],
    ]);
  });

  it('short-circuits with already registered when agy mcp list includes agenthub', async () => {
    const spawnSync = vi.fn<SetupSpawnSync>(() => ({
      status: 0,
      stdout: 'agenthub  /usr/bin/node /opt/agenthub/dist/cli.js mcp\n',
    }));
    const { program, out, err } = makeProgram({ spawnSync });

    await program.parseAsync(['node', 'agenthub', 'setup', 'agy']);

    expect(process.exitCode).toBeUndefined();
    expect(err).toEqual([]);
    expect(out).toEqual(['already registered']);
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync).toHaveBeenCalledWith('agy', ['mcp', 'list'], { encoding: 'utf8' });
  });

  it('uses only a successful stdout agenthub row when checking agy mcp list', async () => {
    const spawnSync = vi.fn<SetupSpawnSync>((_cmd, args) => args[1] === 'list'
      ? { status: 0, stdout: 'No servers registered\n', stderr: 'agenthub is mentioned in a warning\n' }
      : { status: 0, stdout: '' });
    const { program, out, err } = makeProgram({ spawnSync });

    await program.parseAsync(['node', 'agenthub', 'setup', 'agy']);

    expect(process.exitCode).toBeUndefined();
    expect(err).toEqual([]);
    expect(out[0]).toBe('agy mcp add agenthub /usr/bin/node /opt/agenthub/dist/cli.js mcp');
    expect(spawnSync).toHaveBeenCalledTimes(2);
  });

  it('does not continue registering when agy mcp list fails', async () => {
    const spawnSync = vi.fn<SetupSpawnSync>(() => ({ status: 2, stderr: 'list failed' }));
    const { program, err } = makeProgram({ spawnSync });

    await program.parseAsync(['node', 'agenthub', 'setup', 'agy']);

    expect(process.exitCode).toBe(1);
    expect(err).toEqual(['list failed']);
    expect(spawnSync).toHaveBeenCalledTimes(1);
  });

  it('runs agy mcp remove only when the listed agenthub command is ours', async () => {
    const spawnSync = vi.fn<SetupSpawnSync>((_cmd, args) => args[1] === 'list'
      ? { status: 0, stdout: 'agenthub  /usr/bin/node /opt/agenthub/dist/cli.js mcp\n' }
      : { status: 0, stdout: '' });
    const { program, out, err } = makeProgram({ spawnSync });

    await program.parseAsync(['node', 'agenthub', 'setup', 'agy', '--remove']);

    expect(process.exitCode).toBeUndefined();
    expect(err).toEqual([]);
    expect(out).toEqual(['agy mcp remove agenthub']);
    expect(spawnSync).toHaveBeenCalledTimes(2);
    expect(spawnSync).toHaveBeenNthCalledWith(1, 'agy', ['mcp', 'list'], { encoding: 'utf8' });
    expect(spawnSync).toHaveBeenNthCalledWith(2, 'agy', ['mcp', 'remove', 'agenthub'], { encoding: 'utf8' });
  });

  it('leaves an agy agenthub entry unchanged when it was not created by setup', async () => {
    const spawnSync = vi.fn<SetupSpawnSync>(() => ({
      status: 0,
      stdout: 'other-agent  /usr/bin/node /opt/agenthub/dist/cli.js mcp\nagenthub  /usr/bin/node /usr/local/bin/custom.js mcp\n',
    }));
    const { program, out, err } = makeProgram({ spawnSync });

    await program.parseAsync(['node', 'agenthub', 'setup', 'agy', '--remove']);

    expect(process.exitCode).toBeUndefined();
    expect(err).toEqual([]);
    expect(out).toEqual(['not created by agenthub setup; left unchanged']);
    expect(spawnSync).toHaveBeenCalledTimes(1);
  });

  it('prints command and executes nothing on --dry-run (add and remove)', async () => {
    const addCase = makeProgram();
    await addCase.program.parseAsync(['node', 'agenthub', 'setup', 'agy', '--dry-run']);
    expect(addCase.spawnSync).not.toHaveBeenCalled();
    expect(addCase.err).toEqual([]);
    expect(addCase.out).toEqual(['agy mcp add agenthub /usr/bin/node /opt/agenthub/dist/cli.js mcp']);

    const removeCase = makeProgram();
    await removeCase.program.parseAsync(['node', 'agenthub', 'setup', 'agy', '--remove', '--dry-run']);
    expect(removeCase.spawnSync).not.toHaveBeenCalled();
    expect(removeCase.err).toEqual([]);
    expect(removeCase.out).toEqual(['agy mcp remove agenthub']);
  });

  it('exits with code 2 when agy binary is missing (ENOENT)', async () => {
    const missing = Object.assign(new Error('spawnSync agy ENOENT'), { code: 'ENOENT' });
    const spawnSync = vi.fn<SetupSpawnSync>(() => ({ status: null, error: missing }));
    const { program, err } = makeProgram({ spawnSync });

    await program.parseAsync(['node', 'agenthub', 'setup', 'agy']);

    expect(process.exitCode).toBe(2);
    expect(err[0]).toContain('agy');
    expect(spawnSync).toHaveBeenCalledTimes(1);
  });

  it('exits with code 2 on --remove when agy binary is missing (ENOENT)', async () => {
    const missing = Object.assign(new Error('spawnSync agy ENOENT'), { code: 'ENOENT' });
    const spawnSync = vi.fn<SetupSpawnSync>(() => ({ status: null, error: missing }));
    const { program, err } = makeProgram({ spawnSync });

    await program.parseAsync(['node', 'agenthub', 'setup', 'agy', '--remove']);

    expect(process.exitCode).toBe(2);
    expect(err[0]).toContain('agy');
  });

  it('exits with code 1 when agy mcp add returns non-zero', async () => {
    const spawnSync = vi.fn<SetupSpawnSync>((_cmd, args) => {
      if (args[1] === 'list') return { status: 0, stdout: '' };
      return { status: 1, stderr: 'failed to write config' };
    });
    const { program, err } = makeProgram({ spawnSync });

    await program.parseAsync(['node', 'agenthub', 'setup', 'agy']);

    expect(process.exitCode).toBe(1);
    expect(err).toEqual(['failed to write config']);
  });
});

describe('agenthub setup opencode', () => {
  it('runs opencode mcp add in cwd with exact argv when not registered', async () => {
    const { program, out, err, spawnSync } = makeProgram();

    await program.parseAsync(['node', 'agenthub', 'setup', 'opencode']);

    expect(process.exitCode).toBeUndefined();
    expect(err).toEqual([]);
    expect(out).toEqual(['opencode mcp add agenthub -- /usr/bin/node /opt/agenthub/dist/cli.js mcp']);
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync).toHaveBeenCalledWith(
      'opencode',
      ['mcp', 'add', 'agenthub', '--', '/usr/bin/node', '/opt/agenthub/dist/cli.js', 'mcp'],
      { cwd, encoding: 'utf8' },
    );
  });

  it('short-circuits with already registered when opencode.json contains mcp.servers.agenthub', async () => {
    writeFileSync(
      join(cwd, 'opencode.json'),
      JSON.stringify({
        theme: 'dark',
        mcp: {
          servers: {
            agenthub: { type: 'local', command: ['/usr/bin/node', '/opt/agenthub/dist/cli.js', 'mcp'] },
          },
        },
      }),
      'utf8',
    );
    const { program, out, err, spawnSync } = makeProgram();

    await program.parseAsync(['node', 'agenthub', 'setup', 'opencode']);

    expect(process.exitCode).toBeUndefined();
    expect(err).toEqual([]);
    expect(out).toEqual(['already registered']);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('runs opencode mcp add when opencode.json has only other servers', async () => {
    writeFileSync(
      join(cwd, 'opencode.json'),
      JSON.stringify({
        mcp: { servers: { other: { type: 'local', command: ['other'] } } },
      }),
      'utf8',
    );
    const { program, err, spawnSync } = makeProgram();

    await program.parseAsync(['node', 'agenthub', 'setup', 'opencode']);

    expect(process.exitCode).toBeUndefined();
    expect(err).toEqual([]);
    expect(spawnSync).toHaveBeenCalledTimes(1);
  });

  it('removes only mcp.servers.agenthub from opencode.json and preserves all other keys', async () => {
    const configPath = join(cwd, 'opencode.json');
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          theme: 'nord',
          model: 'opencode/deepseek-v4.1-flash-free',
          mcp: {
            enabled: true,
            servers: {
              agenthub: { type: 'local', command: ['/usr/bin/node', '/opt/agenthub/dist/cli.js', 'mcp'] },
              other: { type: 'local', command: ['other-mcp'] },
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    const { program, out, err, spawnSync } = makeProgram();

    await program.parseAsync(['node', 'agenthub', 'setup', 'opencode', '--remove']);

    expect(process.exitCode).toBeUndefined();
    expect(err).toEqual([]);
    expect(out[0]).toContain('opencode.json');
    expect(spawnSync).not.toHaveBeenCalled();

    const updated = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(updated).toEqual({
      theme: 'nord',
      model: 'opencode/deepseek-v4.1-flash-free',
      mcp: {
        enabled: true,
        servers: {
          other: { type: 'local', command: ['other-mcp'] },
        },
      },
    });
  });

  it('removes empty mcp/servers containers and deletes a completely empty config', async () => {
    const configPath = join(cwd, 'opencode.json');
    writeFileSync(configPath, JSON.stringify({
      mcp: { servers: { agenthub: { type: 'local', command: ['/usr/bin/node', '/opt/agenthub/dist/cli.js', 'mcp'] } } },
    }), 'utf8');
    const { program, err } = makeProgram();

    await program.parseAsync(['node', 'agenthub', 'setup', 'opencode', '--remove']);

    expect(process.exitCode).toBeUndefined();
    expect(err).toEqual([]);
    expect(existsSync(configPath)).toBe(false);
  });

  it('leaves opencode entries with a different command unchanged', async () => {
    const configPath = join(cwd, 'opencode.json');
    const original = JSON.stringify({
      mcp: { servers: { agenthub: { type: 'local', command: ['/usr/bin/node', '/custom/cli.js', 'mcp'] } } },
    });
    writeFileSync(configPath, original, 'utf8');
    const { program, out, err } = makeProgram();

    await program.parseAsync(['node', 'agenthub', 'setup', 'opencode', '--remove']);

    expect(process.exitCode).toBeUndefined();
    expect(err).toEqual([]);
    expect(out).toEqual(['not created by agenthub setup; left unchanged']);
    expect(readFileSync(configPath, 'utf8')).toBe(original);
  });

  it('handles --remove cleanly when opencode.json does not exist or lacks agenthub', async () => {
    const missingCase = makeProgram();
    await missingCase.program.parseAsync(['node', 'agenthub', 'setup', 'opencode', '--remove']);
    expect(process.exitCode).toBeUndefined();
    expect(missingCase.out).toEqual(['not registered']);
    expect(existsSync(join(cwd, 'opencode.json'))).toBe(false);

    const configPath = join(cwd, 'opencode.json');
    const original = JSON.stringify({ theme: 'light', mcp: { servers: { other: {} } } });
    writeFileSync(configPath, original, 'utf8');
    const absentCase = makeProgram();
    await absentCase.program.parseAsync(['node', 'agenthub', 'setup', 'opencode', '--remove']);
    expect(process.exitCode).toBeUndefined();
    expect(absentCase.out).toEqual(['not registered']);
    expect(readFileSync(configPath, 'utf8')).toBe(original);
  });

  it('executes nothing and leaves opencode.json untouched on --dry-run', async () => {
    const addCase = makeProgram();
    await addCase.program.parseAsync(['node', 'agenthub', 'setup', 'opencode', '--dry-run']);
    expect(addCase.spawnSync).not.toHaveBeenCalled();
    expect(addCase.out).toEqual([
      'opencode mcp add agenthub -- /usr/bin/node /opt/agenthub/dist/cli.js mcp',
    ]);
    expect(existsSync(join(cwd, 'opencode.json'))).toBe(false);

    const configPath = join(cwd, 'opencode.json');
    const original = JSON.stringify({ mcp: { servers: { agenthub: { type: 'local' } } } });
    writeFileSync(configPath, original, 'utf8');
    const removeCase = makeProgram();
    await removeCase.program.parseAsync(['node', 'agenthub', 'setup', 'opencode', '--remove', '--dry-run']);
    expect(removeCase.spawnSync).not.toHaveBeenCalled();
    expect(removeCase.out[0]).toContain('mcp.servers.agenthub');
    expect(readFileSync(configPath, 'utf8')).toBe(original);
  });

  it('exits with code 2 when opencode binary is missing (ENOENT)', async () => {
    const missing = Object.assign(new Error('spawnSync opencode ENOENT'), { code: 'ENOENT' });
    const spawnSync = vi.fn<SetupSpawnSync>(() => ({ status: null, error: missing }));
    const { program, err } = makeProgram({ spawnSync });

    await program.parseAsync(['node', 'agenthub', 'setup', 'opencode']);

    expect(process.exitCode).toBe(2);
    expect(err[0]).toContain('opencode');
  });

  it('exits with code 2 when opencode.json is invalid JSON', async () => {
    writeFileSync(join(cwd, 'opencode.json'), '{not-valid-json', 'utf8');
    const { program, err, spawnSync } = makeProgram();

    await program.parseAsync(['node', 'agenthub', 'setup', 'opencode']);

    expect(process.exitCode).toBe(2);
    expect(err[0]).toContain('opencode.json');
    expect(spawnSync).not.toHaveBeenCalled();
  });
});
