import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import {
  newTeamId, resolveTeam, appendEvent, readEvents, teamState, previousDone,
  channelFile, serializeEvent, findTeamOfRun, assertTeamId, teamsDir,
  TEAM_ID_RE, MAX_LINE_BYTES,
} from '../../src/team/channel.js';
import { appendRun } from '../../src/run/store.js';

let tmp: string;
const cwd = '/proj/app';
const saved = { ...process.env };

beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'agenthub-team-')); process.env.AGENTHUB_DATA = tmp; });
afterEach(() => { process.env = { ...saved }; rmSync(tmp, { recursive: true, force: true }); });

const t0 = new Date(2026, 11, 22, 19, 30).getTime();
const base = (teamId: string, runId: string, agent: string) => ({ teamId, runId, agent });

describe('team channel', () => {
  it('newTeamId uses local yyyymmddHHMM', () => {
    expect(newTeamId('adapters', t0)).toBe('adapters-202612221930');
  });

  it('rejects invalid team names', () => {
    expect(() => resolveTeam(cwd, 'Bad Name')).toThrow(/invalid team name/);
  });

  it('reuses an active instance, creates new after all left or with forceNew', () => {
    const a = resolveTeam(cwd, 'adapters', { now: t0 });
    appendEvent(cwd, { ...base(a, 'run_1', 'opencode:build'), kind: 'joined', ts: t0 });
    expect(resolveTeam(cwd, 'adapters', { now: t0 + 60_000 })).toBe(a);
    expect(resolveTeam(cwd, 'adapters', { now: t0 + 60_000, forceNew: true })).not.toBe(a);
    appendEvent(cwd, { ...base(a, 'run_1', 'opencode:build'), kind: 'left', ts: t0 + 1000 });
    const later = resolveTeam(cwd, 'adapters', { now: t0 + 120_000 });
    expect(later).not.toBe(a);
  });

  it('concurrent appends stay line-atomic', async () => {
    const id = resolveTeam(cwd, 'race', { now: t0 });
    const file = channelFile(cwd, id);
    const mk = (w: number) => {
      const lines = Array.from({ length: 200 }, (_, i) => serializeEvent({
        id: `ev_${w}_${i}`, ts: t0 + i, teamId: id, runId: `run_${w}`, agent: 'x', kind: 'message', text: 'y'.repeat(3500),
      }));
      const script = join(tmp, `w${w}.json`);
      writeFileSync(script, JSON.stringify(lines));
      return new Promise<void>((resolve, reject) => {
        const p = spawn(process.execPath, ['-e',
          `const fs=require('fs');for(const l of JSON.parse(fs.readFileSync(${JSON.stringify(script)},'utf8')))fs.appendFileSync(${JSON.stringify(file)},l,'utf8')`]);
        p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error('child ' + c))));
      });
    };
    await Promise.all([mk(1), mk(2)]);
    const raw = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    expect(raw).toHaveLength(400);
    for (const l of raw) expect(() => JSON.parse(l)).not.toThrow();
    expect(readEvents(cwd, id)).toHaveLength(400);
  });

  it('expired claims are ignored and release removes a claim', () => {
    const id = resolveTeam(cwd, 'c', { now: t0 });
    appendEvent(cwd, { ...base(id, 'run_1', 'a'), kind: 'claim', paths: ['src/x.ts'], ttlMs: 10, ts: t0 });
    appendEvent(cwd, { ...base(id, 'run_2', 'b'), kind: 'claim', paths: ['src/y.ts', 'src/z.ts'], ts: t0 });
    expect(teamState(cwd, id, t0 + 5).claims.map((c) => c.path).sort()).toEqual(['src/x.ts', 'src/y.ts', 'src/z.ts']);
    expect(teamState(cwd, id, t0 + 11).claims.map((c) => c.path).sort()).toEqual(['src/y.ts', 'src/z.ts']);
    appendEvent(cwd, { ...base(id, 'run_2', 'b'), kind: 'release', paths: ['src/y.ts'], ts: t0 + 20 });
    expect(teamState(cwd, id, t0 + 30).claims.map((c) => c.path)).toEqual(['src/z.ts']);
    appendEvent(cwd, { ...base(id, 'run_2', 'b'), kind: 'left', ts: t0 + 40 });
    expect(teamState(cwd, id, t0 + 50).claims).toEqual([]);
  });

  it('truncates long text to 4000 chars and keeps lines within the byte budget', () => {
    const id = resolveTeam(cwd, 't', { now: t0 });
    const ev = appendEvent(cwd, { ...base(id, 'run_1', 'a'), kind: 'message', text: 'q'.repeat(5000) });
    expect(ev.text).toHaveLength(4000);
    expect(ev.truncated).toBe(true);
    const emoji = appendEvent(cwd, { ...base(id, 'run_1', 'a'), kind: 'message', text: '🙂'.repeat(3000) });
    expect(Buffer.byteLength(serializeEvent(emoji))).toBeLessThanOrEqual(MAX_LINE_BYTES);
  });

  it('teamState builds members with role, last step and done', () => {
    const id = resolveTeam(cwd, 'm', { now: t0 });
    appendEvent(cwd, { ...base(id, 'run_1', 'opencode:build'), kind: 'joined', role: 'adapter', text: 'write it', ts: t0 });
    appendEvent(cwd, { ...base(id, 'run_1', 'opencode:build'), kind: 'step', action: 'wrote tests', ts: t0 + 1 });
    appendEvent(cwd, { ...base(id, 'run_1', 'opencode:build'), kind: 'done', summary: 'all green', ts: t0 + 2 });
    const [m] = teamState(cwd, id, t0 + 3).members;
    expect(m).toMatchObject({ runId: 'run_1', role: 'adapter', task: 'write it', lastStep: 'wrote tests', done: 'all green' });
  });

  it('readEvents since id returns only newer events', () => {
    const id = resolveTeam(cwd, 's', { now: t0 });
    const e1 = appendEvent(cwd, { ...base(id, 'r', 'a'), kind: 'message', text: '1', ts: t0 });
    appendEvent(cwd, { ...base(id, 'r', 'a'), kind: 'message', text: '2', ts: t0 + 1 });
    expect(readEvents(cwd, id, e1.id).map((e) => e.text)).toEqual(['2']);
  });

  it('previousDone returns done summaries of the older instance only', () => {
    const old = resolveTeam(cwd, 'p', { now: t0, forceNew: true });
    appendEvent(cwd, { ...base(old, 'r1', 'a'), kind: 'done', summary: 'old work', ts: t0 });
    const cur = resolveTeam(cwd, 'p', { now: t0 + 3600_000, forceNew: true });
    appendEvent(cwd, { ...base(cur, 'r2', 'a'), kind: 'done', summary: 'new work', ts: t0 + 3600_000 });
    expect(previousDone(cwd, 'p', cur)).toEqual(['a: old work']);
  });

  it('findTeamOfRun resolves via runs.jsonl', () => {
    appendRun({ runId: 'run_t', ts: t0, cwd, agent: 'a', agentType: 'opencode', parentLink: 'none', task: 'x', status: 'running', team: 'p-202612221930' });
    expect(findTeamOfRun('run_t')).toEqual({ cwd, teamId: 'p-202612221930' });
    expect(findTeamOfRun('run_none')).toBeUndefined();
  });

  it('accepts valid team ids in assertTeamId and channelFile', () => {
    for (const id of ['smoke-202612230809', 'smoke-202612230809-2']) {
      expect(TEAM_ID_RE.test(id)).toBe(true);
      expect(() => assertTeamId(id)).not.toThrow();
      expect(channelFile(cwd, id)).toBe(resolve(teamsDir(cwd), `${id}.jsonl`));
    }
  });

  it('rejects invalid or path-traversal team ids across channel helpers', () => {
    for (const bad of ['../../runs', 'a/b', '', 'Smoke-202612230809']) {
      expect(TEAM_ID_RE.test(bad)).toBe(false);
      expect(() => assertTeamId(bad)).toThrow(`invalid team id "${bad}"`);
      expect(() => channelFile(cwd, bad)).toThrow(`invalid team id "${bad}"`);
      expect(() => readEvents(cwd, bad)).toThrow(`invalid team id "${bad}"`);
      expect(() => teamState(cwd, bad)).toThrow(`invalid team id "${bad}"`);
      expect(() => resolveTeam(cwd, 'smoke', { teamId: bad })).toThrow(`invalid team id "${bad}"`);
    }
  });

  it('appendEvent rejects invalid team id without creating any file', () => {
    for (const bad of ['../../runs', 'a/b', '', 'Smoke-202612230809']) {
      expect(() => appendEvent(cwd, { ...base(bad, 'run_1', 'a'), kind: 'message', text: 'x' }))
        .toThrow(`invalid team id "${bad}"`);
    }
    expect(existsSync(join(tmp, 'runs.jsonl'))).toBe(false);
    expect(existsSync(teamsDir(cwd))).toBe(false);
  });

  it('reuses a newly created empty channel within 60s before joined is written and increments counter atomically on forceNew', () => {
    const a = resolveTeam(cwd, 'split', { now: t0 });
    expect(resolveTeam(cwd, 'split', { now: t0 })).toBe(a);
    expect(resolveTeam(cwd, 'split', { now: t0 + 30_000 })).toBe(a);

    const stale = resolveTeam(cwd, 'split', { now: t0 + 61_000 });
    expect(stale).not.toBe(a);

    const f1 = resolveTeam(cwd, 'atomic', { now: t0, forceNew: true });
    const f2 = resolveTeam(cwd, 'atomic', { now: t0, forceNew: true });
    expect(f1).toBe('atomic-202612221930');
    expect(f2).toBe('atomic-202612221930-2');
  });

  it('preserves file append order in readEvents and teamState regardless of ts or id ordering', () => {
    const id = resolveTeam(cwd, 'order', { now: t0 });
    const file = channelFile(cwd, id);
    const claimEv = {
      id: 'ev_zzzz', ts: t0, teamId: id, runId: 'run_1', agent: 'a',
      kind: 'claim' as const, paths: ['src/a.ts'],
    };
    const releaseEv = {
      id: 'ev_aaaa', ts: t0, teamId: id, runId: 'run_1', agent: 'a',
      kind: 'release' as const, paths: ['src/a.ts'],
    };
    const msgAfter = {
      id: 'ev_0001', ts: t0 - 1, teamId: id, runId: 'run_2', agent: 'b',
      kind: 'message' as const, text: 'after release',
    };
    writeFileSync(
      file,
      serializeEvent(claimEv) + serializeEvent(releaseEv) + serializeEvent(msgAfter),
      'utf8',
    );

    expect(readEvents(cwd, id).map((e) => e.id)).toEqual(['ev_zzzz', 'ev_aaaa', 'ev_0001']);
    expect(teamState(cwd, id, t0 + 1).claims).toEqual([]);
    expect(readEvents(cwd, id, 'ev_zzzz').map((e) => e.id)).toEqual(['ev_aaaa', 'ev_0001']);
    expect(readEvents(cwd, id, 'ev_aaaa').map((e) => e.id)).toEqual(['ev_0001']);
  });

  it('creates teams dir with 0o700 and new channel files with 0o600 without changing existing files', () => {
    const id = resolveTeam(cwd, 'perms', { now: t0 });
    const dir = teamsDir(cwd);
    const file = channelFile(cwd, id);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const directId = newTeamId('perms-direct', t0);
    const directFile = channelFile(cwd, directId);
    appendEvent(cwd, { ...base(directId, 'run_1', 'a'), kind: 'message', text: 'hi', ts: t0 });
    expect(statSync(directFile).mode & 0o777).toBe(0o600);

    chmodSync(directFile, 0o644);
    appendEvent(cwd, { ...base(directId, 'run_1', 'a'), kind: 'message', text: 'again', ts: t0 + 1 });
    expect(statSync(directFile).mode & 0o777).toBe(0o644);
  });
});
