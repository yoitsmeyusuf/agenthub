import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgent, startBackground } from '../../src/run/run.js';
import { appendRun, readRuns } from '../../src/run/store.js';
import { appendEvent, readEvents, resolveTeam, teamState } from '../../src/team/channel.js';
import { buildPreamble } from '../../src/team/preamble.js';

const savedEnv = { ...process.env };
let home: string;
let data: string;
let cwd: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agenthub-team-home-'));
  data = mkdtempSync(join(tmpdir(), 'agenthub-team-data-'));
  cwd = mkdtempSync(join(tmpdir(), 'agenthub-team-project-'));
  process.env.AGENTHUB_HOME = home;
  process.env.AGENTHUB_DATA = data;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.OPENCODE_CONFIG_CONTENT;
});

afterEach(() => {
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

interface SpawnCall {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

function opencodeSpawn(
  calls: SpawnCall[],
  opts: { text?: string; emitOutput?: boolean; onRun?: (env?: NodeJS.ProcessEnv) => void } = {},
) {
  return ((command: string, args: string[], spawnOpts: { env?: NodeJS.ProcessEnv }) => {
    calls.push({ command, args, env: spawnOpts.env });
    const child = new EventEmitter() as any;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    setImmediate(() => {
      opts.onRun?.(spawnOpts.env);
      if (opts.emitOutput !== false) {
        child.stdout.write(JSON.stringify({
          type: 'text', timestamp: 1, sessionID: 'ses_team',
          part: { type: 'text', text: opts.text ?? 'done output' },
        }) + '\n');
      }
      child.stdout.end();
      setImmediate(() => child.emit('close', 0));
    });
    return child;
  }) as unknown as typeof import('node:child_process').spawn;
}

function agySpawn(calls: SpawnCall[], response = 'agy done') {
  return ((command: string, args: string[], spawnOpts: { env?: NodeJS.ProcessEnv }) => {
    calls.push({ command, args, env: spawnOpts.env });
    const child = new EventEmitter() as any;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    setImmediate(() => {
      child.stdout.write(JSON.stringify({ type: 'init', conversation_id: 'conv_team' }) + '\n');
      child.stdout.write(JSON.stringify({
        type: 'result', event: 'result', status: 'SUCCESS',
        result: { status: 'SUCCESS', response },
      }) + '\n');
      child.stdout.end();
      setImmediate(() => child.emit('close', 0));
    });
    return child;
  }) as unknown as typeof import('node:child_process').spawn;
}

describe('agenthub run --team', () => {
  it('merges existing OPENCODE_CONFIG_CONTENT and prepends team prompt', async () => {
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      theme: 'x',
      mcp: { existing: { type: 'local', command: ['old'] } },
    });
    const calls: SpawnCall[] = [];
    const result = await runAgent(
      { agent: 'opencode:plan', task: 'review this', cwd, readOnly: true, team: 'alpha', role: 'reviewer' },
      { spawn: opencodeSpawn(calls) },
    );

    expect(result.exitCode).toBe(0);
    expect(result.runId).toMatch(/^run_/);
    expect(calls).toHaveLength(1);
    const prompt = calls[0]!.args.at(-1)!;
    expect(prompt.startsWith('## Ekip:')).toBe(true);
    expect(prompt).toContain(result.runId);
    expect(prompt.endsWith('---\nreview this')).toBe(true);

    expect(calls[0]!.env!.AGENTHUB_RUN_ID).toBe(result.runId);
    const config = JSON.parse(calls[0]!.env!.OPENCODE_CONFIG_CONTENT!);
    expect(config.theme).toBe('x');
    expect(config.mcp.existing.command).toEqual(['old']);
    expect(config.mcp.servers.agenthub.type).toBe('local');
    expect(config.mcp.servers.agenthub.command[2]).toBe('mcp');
    expect(config.mcp.servers.agenthub.environment).toEqual({ AGENTHUB_RUN_ID: result.runId });
  });

  it('writes joined, auto done (auto:true), left in exact order', async () => {
    const calls: SpawnCall[] = [];
    const result = await runAgent(
      { agent: 'opencode:plan', task: 'inspect module', cwd, readOnly: true, team: 'lifecycle', role: 'auditor' },
      { spawn: opencodeSpawn(calls, { text: 'audit summary' }) },
    );

    expect(result.exitCode).toBe(0);
    const teamId = readRuns().find((r) => r.runId === result.runId)!.team!;
    const events = readEvents(cwd, teamId);
    expect(events.map((e) => e.kind)).toEqual(['joined', 'done', 'left']);
    expect(events[0]).toMatchObject({ kind: 'joined', runId: result.runId, role: 'auditor' });
    expect(events[1]).toMatchObject({ kind: 'done', runId: result.runId, auto: true, summary: 'audit summary' });
    expect(events[2]).toMatchObject({ kind: 'left', runId: result.runId, status: 'succeeded' });
  });

  it('warns when a tool-enabled team run records no team events beyond joined', async () => {
    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const calls: SpawnCall[] = [];

    const result = await runAgent(
      { agent: 'opencode:plan', task: 'inspect module', cwd, readOnly: true, team: 'silent' },
      { spawn: opencodeSpawn(calls, { emitOutput: false }) },
    );

    expect(stderrChunks.join('')).toContain('agenthub: opencode:plan ekip araçlarını hiç kullanmadı (model MCP araçlarını görmemiş olabilir)');
    expect(result.output).toContain('· ⚠ ekip araçları kullanılmadı');
  });

  it('does not warn when the team run writes an event', async () => {
    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const calls: SpawnCall[] = [];

    const result = await runAgent(
      { agent: 'opencode:plan', task: 'inspect module', cwd, readOnly: true, team: 'active' },
      {
        spawn: opencodeSpawn(calls, {
          emitOutput: false,
          onRun: (env) => {
            const runId = env!.AGENTHUB_RUN_ID!;
            const teamId = readRuns().find((r) => r.runId === runId)!.team!;
            appendEvent(cwd, { teamId, runId, agent: 'opencode:plan', kind: 'message', text: 'working' });
          },
        }),
      },
    );

    expect(stderrChunks.join('')).not.toContain('ekip araçlarını hiç kullanmadı');
    expect(result.output).not.toContain('· ⚠ ekip araçları kullanılmadı');
  });

  it('releases active claims of the run after exit', async () => {
    const calls: SpawnCall[] = [];
    let claimedTeamId = '';
    const result = await runAgent(
      { agent: 'opencode:plan', task: 'work on files', cwd, readOnly: true, team: 'claims' },
      {
        spawn: opencodeSpawn(calls, {
          onRun: (env) => {
            const runId = env!.AGENTHUB_RUN_ID!;
            const rec = readRuns().find((r) => r.runId === runId)!;
            claimedTeamId = rec.team!;
            appendEvent(cwd, {
              teamId: claimedTeamId,
              runId,
              agent: 'opencode:plan',
              kind: 'claim',
              paths: ['src/a.ts', 'src/b.ts'],
            });
          },
        }),
      },
    );

    expect(result.exitCode).toBe(0);
    expect(claimedTeamId).toBeTruthy();
    const events = readEvents(cwd, claimedTeamId);
    const releaseIdx = events.findIndex((e) => e.kind === 'release' && e.runId === result.runId);
    const leftIdx = events.findIndex((e) => e.kind === 'left' && e.runId === result.runId);
    expect(releaseIdx).toBeGreaterThan(-1);
    expect(leftIdx).toBeGreaterThan(releaseIdx);
    expect(events[releaseIdx]!.paths).toEqual(['src/a.ts', 'src/b.ts']);
    expect(teamState(cwd, claimedTeamId).claims).toEqual([]);
  });

  it('recording parent run copies parent Claude session and depth', async () => {
    appendRun({
      runId: 'run_parent', ts: 1, cwd, agent: 'opencode:plan', agentType: 'opencode',
      parentClaudeSession: 'claude-session-x', parentLink: 'exact', task: 'parent', status: 'succeeded',
    });
    const calls: SpawnCall[] = [];
    const result = await runAgent(
      { agent: 'opencode:plan', task: 'child', cwd, readOnly: true, team: 'childteam', parentRun: 'run_parent', depth: 2 },
      { spawn: opencodeSpawn(calls) },
    );
    const record = readRuns().find((r) => r.runId === result.runId)!;
    expect(record.parentClaudeSession).toBe('claude-session-x');
    expect(record.parentLink).toBe('exact');
    expect(record.depth).toBe(2);
    expect(record.parentRun).toBe('run_parent');
  });

  it('adds orchestrator message count to footer when messages to orchestrator exist', async () => {
    const teamId = resolveTeam(cwd, 'orch', { now: 1_000_000 });
    // Earlier message before run starts should not be counted
    appendEvent(cwd, {
      teamId, runId: 'run_earlier', agent: 'opencode:plan', kind: 'message',
      to: 'orchestrator', text: 'old ping', ts: 1_000_000,
    });

    const calls: SpawnCall[] = [];
    const result = await runAgent(
      { agent: 'opencode:plan', task: 'report back', cwd, readOnly: true, teamId },
      {
        now: () => 2_000_000,
        spawn: opencodeSpawn(calls, {
          onRun: (env) => {
            const runId = env!.AGENTHUB_RUN_ID!;
            appendEvent(cwd, {
              teamId, runId, agent: 'opencode:plan', kind: 'message',
              to: 'orchestrator', text: 'need decision 1', ts: 2_000_001,
            });
            appendEvent(cwd, {
              teamId, runId, agent: 'opencode:plan', kind: 'message',
              to: 'all', text: 'broadcast ignored', ts: 2_000_002,
            });
            appendEvent(cwd, {
              teamId, runId, agent: 'opencode:plan', kind: 'message',
              to: 'orchestrator', text: 'need decision 2', ts: 2_000_003,
            });
          },
        }),
      },
    );

    expect(result.exitCode).toBe(0);
    expect(result.output).toContain(`· 2 mesaj orchestrator'a (agenthub team read ${teamId})`);
  });

  it('warns on stderr and puts Araçların yok in preamble when agy MCP is not registered', async () => {
    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);

    const calls: SpawnCall[] = [];
    const result = await runAgent(
      { agent: 'agy:flash', task: 'inspect code', cwd, readOnly: true, team: 'agywarn' },
      { spawn: agySpawn(calls), checkAgyMcp: () => false },
    );

    expect(result.exitCode).toBe(0);
    expect(stderrChunks.join('')).toContain("agy: agenthub MCP not registered; run 'agenthub setup agy'");
    const prompt = calls[0]!.args.at(-1)!;
    expect(prompt).toContain('## Ekip:');
    expect(prompt).toContain('Araçların yok');
    expect(prompt).toContain('inspect code');
  });

  it('does not warn when agy MCP is registered', async () => {
    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);

    const calls: SpawnCall[] = [];
    const result = await runAgent(
      { agent: 'agy:flash', task: 'inspect code', cwd, readOnly: true, team: 'agyok' },
      { spawn: agySpawn(calls), checkAgyMcp: () => true },
    );

    expect(result.exitCode).toBe(0);
    expect(calls[0]!.env!.AGENTHUB_RUN_ID).toBe(result.runId);
    expect(stderrChunks.join('')).not.toContain('agy: agenthub MCP not registered');
    expect(stderrChunks.join('')).toContain('ekip araçlarını hiç kullanmadı');
    const prompt = calls[0]!.args.at(-1)!;
    expect(prompt).toContain('team_read');
    expect(prompt).not.toContain('Araçların yok');
  });

  it('includes the shell fallback only when team tools are available', () => {
    const state = { teamId: 'demo-202612221930', members: [], claims: [], events: [] };
    const me = { runId: 'run_me', agent: 'opencode:plan' };
    const common = { previous: [], managed: [] };
    const withTools = buildPreamble(state, me, { ...common, hasTools: true });
    const withoutTools = buildPreamble(state, me, { ...common, hasTools: false });

    expect(withTools).toContain("agenthub team tool <araç> '<json argümanlar>'");
    expect(withTools).toContain('run_id ortamdan alınır');
    expect(withoutTools).not.toContain('agenthub team tool');
  });

  it('preamble includes at most the last 20 messages and sections in spec order', () => {
    const events = Array.from({ length: 25 }, (_, i) => ({
      id: `ev_${String(i).padStart(4, '0')}`,
      ts: 1000 + i,
      teamId: 'demo-202612221930',
      runId: 'run_other',
      agent: 'opencode:build',
      kind: 'message' as const,
      text: `msg-${i + 1}`,
    }));
    const preamble = buildPreamble(
      { teamId: 'demo-202612221930', members: [], claims: [], events },
      { runId: 'run_me', agent: 'opencode:plan', role: 'reviewer' },
      { previous: ['opencode:build: finished v1'], managed: [{ name: 'agy:pro', description: 'deep review' }], hasTools: true },
    );

    expect(preamble).not.toContain('msg-1\n');
    expect(preamble).not.toContain('msg-5\n');
    expect(preamble).toContain('msg-6');
    expect(preamble).toContain('msg-25');

    const headings = [
      '## Ekip: demo-202612221930',
      '### Üyeler',
      '### Aktif sahiplenmeler',
      '### Son mesajlar',
      '### Üyelerin son adımları',
      '### Geçen sefer',
      '### Çağırabileceğin ajanlar (ask_agent)',
      '### Ekip kuralları',
      '---',
    ];
    let prevIdx = -1;
    for (const h of headings) {
      const idx = preamble.indexOf(h);
      expect(idx).toBeGreaterThan(prevIdx);
      prevIdx = idx;
    }
  });

  it('startBackground forwards all team flags', () => {
    const existingTeamId = resolveTeam(cwd, 'bgteam');
    const calls: SpawnCall[] = [];
    const bgSpawn = ((command: string, args: string[]) => {
      calls.push({ command, args });
      return { unref: () => {} };
    }) as unknown as typeof import('node:child_process').spawn;

    const r1 = startBackground(
      {
        agent: 'opencode:plan',
        task: 'bg task 1',
        cwd,
        team: 'bgteam',
        teamNew: true,
        role: 'worker',
        parentRun: 'run_parent1',
        depth: 1,
      },
      { spawn: bgSpawn },
    );
    expect(r1.exitCode).toBe(0);
    expect(calls[0]!.args).toEqual(expect.arrayContaining([
      '--team', 'bgteam',
      '--team-new',
      '--role', 'worker',
      '--parent-run', 'run_parent1',
      '--depth', '1',
      '--_runId', r1.runId,
    ]));

    const r2 = startBackground(
      {
        agent: 'opencode:plan',
        task: 'bg task 2',
        cwd,
        teamId: existingTeamId,
      },
      { spawn: bgSpawn },
    );
    expect(r2.exitCode).toBe(0);
    expect(calls[1]!.args).toEqual(expect.arrayContaining([
      '--team-id', existingTeamId,
      '--_runId', r2.runId,
    ]));
  });
});

describe('buildAgyArgs team mode', () => {
  it('allows only the agenthub MCP tools for this session', async () => {
    const { buildAgyArgs } = await import('../../src/run/runners.js');
    const agent = { name: 'agy:flash', type: 'agy', agyTier: 'flash', agyMode: 'read-only' } as any;
    const args = buildAgyArgs(agent, 'görev', { team: true });
    const i = args.indexOf('--settings');
    expect(JSON.parse(args[i + 1])).toEqual({ permissions: { allow: ['mcp(agenthub/*)'] } });
    expect(args[args.indexOf('-p') + 1]).toContain('agenthub team MCP tools');
    expect(buildAgyArgs(agent, 'görev', {})).not.toContain('--settings');
  });
});

describe('ensureOpencodeService', () => {
  it('does nothing when the service reports its URL', async () => {
    const { ensureOpencodeService } = await import('../../src/run/run.js');
    const calls: string[][] = [];
    const sync = ((cmd: string, args: string[]) => { calls.push(args); return { status: 0, stdout: 'http://127.0.0.1:4000\n' }; }) as any;
    ensureOpencodeService(sync);
    expect(calls).toEqual([['service', 'status']]);
  });
  it('starts the service when it is not running', async () => {
    const { ensureOpencodeService } = await import('../../src/run/run.js');
    const calls: string[][] = [];
    const sync = ((cmd: string, args: string[]) => { calls.push(args); return { status: 1, stdout: '' }; }) as any;
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    ensureOpencodeService(sync);
    err.mockRestore();
    expect(calls).toEqual([['service', 'status'], ['service', 'start']]);
  });
});
