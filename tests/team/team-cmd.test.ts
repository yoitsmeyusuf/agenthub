import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendEvent, channelFile, resolveTeam, teamState } from '../../src/team/channel.js';
import { appendRun } from '../../src/run/store.js';
import { agent, team, type TeamDef } from '../../src/team/define.js';
import { loadTeamFile } from '../../src/team/load.js';
import { registerTeamCommands, runTeam } from '../../src/commands/team.js';
import { parseSources } from '../../src/commands/log.js';

let dataDir: string;
let projectDir: string;
let originalData: string | undefined;
let originalRunId: string | undefined;
let originalCwd: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'agenthub-team-cmd-data-'));
  projectDir = mkdtempSync(join(tmpdir(), 'agenthub-team-cmd-project-'));
  originalData = process.env.AGENTHUB_DATA;
  originalRunId = process.env.AGENTHUB_RUN_ID;
  originalCwd = process.cwd();
  process.env.AGENTHUB_DATA = dataDir;
  delete process.env.AGENTHUB_RUN_ID;
  process.chdir(projectDir);
});

afterEach(() => {
  process.chdir(originalCwd);
  if (originalData === undefined) delete process.env.AGENTHUB_DATA;
  else process.env.AGENTHUB_DATA = originalData;
  if (originalRunId === undefined) delete process.env.AGENTHUB_RUN_ID;
  else process.env.AGENTHUB_RUN_ID = originalRunId;
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  process.exitCode = 0;
});

function fakeSpawn(onStart?: (args: string[]) => void, codes: number[] = []): ReturnType<typeof vi.fn> {
  let index = 0;
  return vi.fn((_command: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & { unref: () => void };
    child.unref = () => {};
    onStart?.(args);
    const code = codes[index++] ?? 0;
    queueMicrotask(() => child.emit('close', code));
    return child;
  });
}

const mkTeam = (): TeamDef => team({
  name: 'review',
  maxDepth: 2,
  managed: ['agy:pro'],
  members: [
    agent('opencode:build', { role: 'writer', task: 'write it', files: ['src/a.ts'], readOnly: true }),
    agent('agy:edit', { role: 'reviewer', task: 'review it', timeoutMinutes: 3 }),
  ],
});

describe('team definitions and loader', () => {
  it('validates definitions and preserves helper values', () => {
    const member = agent('opencode:plan', { task: 'inspect' });
    expect(member).toEqual({ agent: 'opencode:plan', task: 'inspect' });
    const def = { name: 'small-team', members: [member] };
    expect(team(def)).toBe(def);
    expect(() => team({ name: 'Bad Name', members: [member] })).toThrow(/invalid team name/);
    expect(() => team({ name: 'empty', members: [] })).toThrow(/non-empty/);
  });

  it('loads a TypeScript team file with a plain-object default export', async () => {
    const path = join(projectDir, 'agenthub.team.ts');
    writeFileSync(path, `export default { name: 'fixture', members: [{ agent: 'opencode:plan', task: 'inspect' }] };\n`);
    await expect(loadTeamFile(path)).resolves.toMatchObject({ name: 'fixture', members: [{ agent: 'opencode:plan', task: 'inspect' }] });
  });

  it('resolves agenthub/team imports in a team file from another project directory', () => {
    const path = join(projectDir, 'agenthub.team.ts');
    writeFileSync(path, `import { team, agent } from 'agenthub/team';\nexport default team({ name: 'aliased', members: [agent('opencode:plan', { task: 'inspect' })] });\n`);
    const loadPath = new URL('../../src/team/load.ts', import.meta.url).href;
    const sourcePath = new URL('../../src/', import.meta.url).href;
    const script = `
      import { registerHooks } from 'node:module';
      import { existsSync } from 'node:fs';
      import { fileURLToPath } from 'node:url';
      registerHooks({ resolve(specifier, context, nextResolve) {
        if (specifier.endsWith('.js') && context.parentURL?.startsWith(${JSON.stringify(sourcePath)})) {
          const tsUrl = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
          if (existsSync(fileURLToPath(tsUrl))) return { url: tsUrl.href, shortCircuit: true };
        }
        return nextResolve(specifier, context);
      }});
      const { loadTeamFile } = await import(${JSON.stringify(loadPath)});
      console.log(JSON.stringify(await loadTeamFile(${JSON.stringify(path)})));
    `;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(JSON.parse(output)).toMatchObject({
      name: 'aliased',
      members: [{ agent: 'opencode:plan', task: 'inspect' }],
    });
  });
});

describe('runTeam', () => {
  it('spawns one child per member with team options and summarizes skips and conflicts', async () => {
    let teamId = '';
    const activeRunIds: string[] = [];
    let eventTs = 1_800_000_000_000;
    const pushEvent = (event: Parameters<typeof appendEvent>[1]) => appendEvent(projectDir, { ...event, ts: eventTs++ });
    const spawn = fakeSpawn((args) => {
      const idIndex = args.indexOf('--team-id');
      teamId = args[idIndex + 1]!;
      const runIdIndex = args.indexOf('--_runId');
      const runId = args[runIdIndex + 1]!;
      activeRunIds.push(runId);
      const agentName = args[2]!;
      const roleIndex = args.indexOf('--role');
      pushEvent({
        teamId, runId, agent: agentName, kind: 'joined',
        role: roleIndex >= 0 ? args[roleIndex + 1] : undefined,
        text: args.at(-1),
      });
      const path = agentName === 'opencode:build' ? './src/shared.ts' : 'src/shared.ts';
      pushEvent({ teamId, runId, agent: agentName, kind: 'claim', paths: [path] });
      if (agentName === 'opencode:build') {
        pushEvent({ teamId, runId, agent: agentName, kind: 'done', summary: 'writer done', followUps: ['check integration'] });
      } else {
        pushEvent({ teamId, runId, agent: agentName, kind: 'message', to: 'orchestrator', text: 'needs attention' });
        for (const [memberRunId, memberAgent] of [[activeRunIds[0]!, 'opencode:build'], [runId, agentName]] as const) {
          pushEvent({ teamId, runId: memberRunId, agent: memberAgent, kind: 'release', paths: ['src/shared.ts'] });
          pushEvent({ teamId, runId: memberRunId, agent: memberAgent, kind: 'left', status: 'succeeded' });
        }
      }
    }, [0, 3]);

    const result = await runTeam(mkTeam(), projectDir, { spawn, cliPath: '/agenthub/dist/cli.js', now: () => 1_800_000_000_000 });
    expect(result.teamId).toBe(teamId);
    expect(spawn).toHaveBeenCalledTimes(2);
    const firstArgs = spawn.mock.calls[0]![1] as string[];
    expect(firstArgs).toEqual([
      '/agenthub/dist/cli.js', 'run', 'opencode:build', '--team-id', teamId,
      '--_runId', activeRunIds[0], '--role', 'writer', '--read-only', '--file', 'src/a.ts', '--managed', 'agy:pro', '--max-depth', '2', 'write it',
    ]);
    const secondArgs = spawn.mock.calls[1]![1] as string[];
    expect(secondArgs).toContain('180000');
    expect(secondArgs).toContain(activeRunIds[1]);
    expect(result.members.map((member) => member.status)).toEqual(['succeeded', 'skipped']);
    expect(result.members[0]?.summary).toBe('writer done');
    expect(result.conflicts).toEqual([{ path: 'src/shared.ts', agents: ['agy:edit', 'opencode:build'] }]);
    expect(result.followUps).toEqual(['check integration']);
    expect(result.orchestratorMessages[0]?.text).toBe('needs attention');
  });

  it('returns immediately in background mode after detaching all child processes', async () => {
    const spawn = fakeSpawn();
    const result = await runTeam(mkTeam(), projectDir, { spawn, background: true });
    expect(result.members).toHaveLength(2);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls[0]![2]).toMatchObject({ detached: true, stdio: 'ignore' });
  });
});

describe('team commands', () => {
  it('accepts team as a log source', () => {
    expect(parseSources('team')).toEqual(['team']);
  });

  it('tool posts as the member selected by --run-id or AGENTHUB_RUN_ID', async () => {
    const teamId = resolveTeam(projectDir, 'tool-command', { forceNew: true });
    const addRun = (runId: string, agentName: string) => {
      appendRun({
        runId, ts: Date.now(), cwd: projectDir, agent: agentName, agentType: 'opencode',
        parentLink: 'none', task: 'test tool command', status: 'running', team: teamId,
      });
      appendEvent(projectDir, { teamId, runId, agent: agentName, kind: 'joined', text: 'test member' });
    };
    addRun('run_explicit', 'opencode:build');
    addRun('run_from_env', 'agy:edit');

    const program = new Command();
    program.exitOverride();
    registerTeamCommands(program, { env: process.env });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await program.parseAsync([
      'node', 'agenthub', 'team', 'tool', 'team_post', '{"text":"explicit post"}', '--run-id', 'run_explicit',
    ]);
    expect(teamState(projectDir, teamId).events.find((event) => event.text === 'explicit post')).toMatchObject({
      runId: 'run_explicit', agent: 'opencode:build', kind: 'message', text: 'explicit post',
    });

    process.env.AGENTHUB_RUN_ID = 'run_from_env';
    await program.parseAsync(['node', 'agenthub', 'team', 'tool', 'team_post', '{"text":"environment post"}']);
    expect(teamState(projectDir, teamId).events.find((event) => event.text === 'environment post')).toMatchObject({
      runId: 'run_from_env', agent: 'agy:edit', kind: 'message', text: 'environment post',
    });

    delete process.env.AGENTHUB_RUN_ID; // env identity wins over --run-id (mismatch is an error)
    await program.parseAsync(['node', 'agenthub', 'team', 'tool', 'team_read', '--run-id', 'run_explicit']);
    expect(log.mock.calls.at(-1)?.[0]).toContain(`Team: ${teamId}`);
    expect(log).toHaveBeenCalledTimes(3);
    expect(error).not.toHaveBeenCalled();
  });

  it('tool reports invalid JSON with exit code 2', async () => {
    const program = new Command();
    program.exitOverride();
    registerTeamCommands(program);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await program.parseAsync(['node', 'agenthub', 'team', 'tool', 'team_post', '{invalid']);

    expect(process.exitCode).toBe(2);
    expect(error.mock.calls.flat().join(' ')).toContain('Invalid JSON arguments');
  });

  it('tool reports unknown run ids as broker errors with exit code 1', async () => {
    const program = new Command();
    program.exitOverride();
    registerTeamCommands(program);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await program.parseAsync(['node', 'agenthub', 'team', 'tool', 'team_post', '{"text":"not posted"}', '--run-id', 'run_missing']);

    expect(process.exitCode).toBe(1);
    expect(error.mock.calls.flat().join(' ')).toContain('unknown run_id "run_missing"');
  });

  it('tool reports unknown tool names as broker errors with exit code 1', async () => {
    const program = new Command();
    program.exitOverride();
    registerTeamCommands(program);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await program.parseAsync(['node', 'agenthub', 'team', 'tool', 'not_a_tool']);

    expect(process.exitCode).toBe(1);
    expect(error.mock.calls.flat().join(' ')).toContain('unknown tool "not_a_tool"');
  });

  it('post writes as orchestrator and read shows only broadcasts and orchestrator-directed messages', async () => {
    const teamId = resolveTeam(projectDir, 'commands', { forceNew: true });
    appendEvent(projectDir, { teamId, runId: 'r1', agent: 'writer', kind: 'message', to: 'all', text: 'broadcast' });
    appendEvent(projectDir, { teamId, runId: 'r2', agent: 'writer', kind: 'message', to: 'agy:edit', text: 'private' });

    const program = new Command();
    program.exitOverride();
    registerTeamCommands(program);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await program.parseAsync(['node', 'agenthub', 'team', 'post', teamId, 'hello', '--to', 'orchestrator']);
    const posted = teamState(projectDir, teamId).events.find((event) => event.text === 'hello')!;
    expect(posted).toMatchObject({ agent: 'orchestrator', runId: 'orchestrator', kind: 'message', to: 'orchestrator', text: 'hello' });

    log.mockClear();
    await program.parseAsync(['node', 'agenthub', 'team', 'read', teamId]);
    const defaultOutput = log.mock.calls.map((call) => call[0]).join('\n');
    expect(defaultOutput).toContain('broadcast');
    expect(defaultOutput).toContain('hello');
    expect(defaultOutput).not.toContain('private');

    log.mockClear();
    await program.parseAsync(['node', 'agenthub', 'team', 'read', teamId, '--all']);
    expect(log.mock.calls.map((call) => call[0]).join('\n')).toContain('private');
  });

  it('status accepts a team name and resolves the latest instance', async () => {
    const teamId = resolveTeam(projectDir, 'status-team', { forceNew: true });
    appendEvent(projectDir, { teamId, runId: 'r1', agent: 'opencode:plan', kind: 'joined', text: 'task' });
    const program = new Command();
    program.exitOverride();
    registerTeamCommands(program);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await program.parseAsync(['node', 'agenthub', 'team', 'status', 'status-team']);
    expect(log.mock.calls[0]?.[0]).toContain(teamId);
    expect(log.mock.calls[0]?.[0]).toContain('opencode:plan');
  });
});
