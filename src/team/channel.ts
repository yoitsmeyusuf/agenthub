import { appendFileSync, closeSync, existsSync, futimesSync, mkdirSync, openSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { claudeProjectDirName, dataDir } from '../paths.js';
import { readRuns } from '../run/store.js';

export type TeamEventKind = 'joined' | 'left' | 'message' | 'claim' | 'release' | 'step'
  | 'interface_change' | 'done' | 'ask' | 'answer';

export interface TeamEvent {
  id: string; ts: number; teamId: string; runId: string; agent: string; kind: TeamEventKind;
  text?: string; to?: string; paths?: string[]; ttlMs?: number;
  n?: number; action?: string; observation?: string; filesChanged?: string[];
  symbol?: string; before?: string; after?: string; file?: string;
  summary?: string; followUps?: string[]; childRunId?: string; role?: string; status?: string;
  auto?: boolean; truncated?: boolean;
}

export interface Claim { runId: string; agent: string; path: string; since: number; expiresAt: number; note?: string }
export interface Member {
  runId: string; agent: string; role?: string; task?: string; joinedAt: number;
  leftAt?: number; status?: string; lastStep?: string; done?: string;
}
export interface TeamState { teamId: string; members: Member[]; claims: Claim[]; events: TeamEvent[] }

export const TEAM_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const TEAM_ID_RE = /^[a-z0-9][a-z0-9-]{0,40}-\d{12}(?:-\d+)?$/;
// Regular-file O_APPEND writes of this size are atomic on Linux local filesystems.
export const MAX_LINE_BYTES = 16_384;
export const MAX_TEXT = 4000;
export const DEFAULT_CLAIM_TTL_MS = 30 * 60_000;
const REUSE_WINDOW_MS = 6 * 3600_000;
const FRESH_EMPTY_WINDOW_MS = 60_000;
const TEXT_FIELDS = ['text', 'observation', 'summary', 'before', 'after', 'action'] as const;

export function assertTeamId(id: string): void {
  if (typeof id !== 'string' || !TEAM_ID_RE.test(id)) {
    throw new Error(`invalid team id "${id}"`);
  }
}

export function teamsDir(cwd: string): string {
  return join(dataDir(), 'teams', claudeProjectDirName(cwd));
}

export function channelFile(cwd: string, teamId: string): string {
  assertTeamId(teamId);
  const dir = resolve(teamsDir(cwd));
  const file = resolve(dir, `${teamId}.jsonl`);
  const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
  if (dirname(file) !== dir || !file.startsWith(prefix)) {
    throw new Error(`invalid team id "${teamId}"`);
  }
  return file;
}

function stamp(now: number): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}`;
}

export function newTeamId(name: string, now = Date.now()): string {
  if (!TEAM_NAME_RE.test(name)) throw new Error(`invalid team name "${name}" (use a-z, 0-9, -)`);
  return `${name}-${stamp(now)}`;
}

/** Team name of an instance id (`adapters-202612221930` → `adapters`). */
export function teamNameOf(teamId: string): string {
  return teamId.replace(/-\d{12}(-\d+)?$/, '');
}

function newEventId(ts: number): string {
  return `ev_${ts.toString(36).padStart(9, '0')}${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`;
}

/** Serializes one event as a single line (with trailing newline) of at most MAX_LINE_BYTES. */
export function serializeEvent(e: TeamEvent): string {
  const ev: TeamEvent = { ...e };
  for (const f of TEXT_FIELDS) {
    const v = ev[f];
    if (typeof v === 'string' && v.length > MAX_TEXT) { (ev as any)[f] = v.slice(0, MAX_TEXT); ev.truncated = true; }
  }
  let line = JSON.stringify(ev);
  // Multibyte text can still exceed the byte budget: shrink the longest text field until it fits.
  while (Buffer.byteLength(line, 'utf8') + 1 > MAX_LINE_BYTES) {
    let longest: (typeof TEXT_FIELDS)[number] | undefined;
    for (const f of TEXT_FIELDS) {
      const v = ev[f];
      if (typeof v === 'string' && (!longest || v.length > (ev[longest] as string).length)) longest = f;
    }
    if (!longest || (ev[longest] as string).length === 0) {
      if (ev.paths && ev.paths.length > 1) { ev.paths = ev.paths.slice(0, Math.ceil(ev.paths.length / 2)); ev.truncated = true; line = JSON.stringify(ev); continue; }
      break;
    }
    const v = ev[longest] as string;
    (ev as any)[longest] = v.slice(0, Math.floor(v.length * 0.8));
    ev.truncated = true;
    line = JSON.stringify(ev);
  }
  return line + '\n';
}

export function appendEvent(cwd: string, e: Omit<TeamEvent, 'id' | 'ts'> & { ts?: number }): TeamEvent {
  const ts = e.ts ?? Date.now();
  const ev = { ...e, ts, id: newEventId(ts) } as TeamEvent;
  const file = channelFile(cwd, ev.teamId);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const line = serializeEvent(ev);
  appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 }); // single O_APPEND write → line-atomic across processes
  return JSON.parse(line) as TeamEvent;
}

export function readEvents(cwd: string, teamId: string, sinceId?: string): TeamEvent[] {
  const file = channelFile(cwd, teamId);
  if (!existsSync(file)) return [];
  const out: TeamEvent[] = [];
  const text = readFileSync(file, 'utf8');
  const end = text.lastIndexOf('\n');
  if (end < 0) return [];
  for (const line of text.slice(0, end).split('\n')) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line) as TeamEvent;
      if (typeof ev.id === 'string' && typeof ev.kind === 'string') out.push(ev);
    } catch { /* skip corrupt line */ }
  }
  if (!sinceId) return out;
  const i = out.findIndex((ev) => ev.id === sinceId);
  return i < 0 ? out : out.slice(i + 1);
}

export function teamState(cwd: string, teamId: string, now = Date.now()): TeamState {
  const events = readEvents(cwd, teamId);
  const members = new Map<string, Member>();
  const claims = new Map<string, Claim>(); // key runId\0path
  const ensure = (ev: TeamEvent): Member => {
    let m = members.get(ev.runId);
    if (!m) { m = { runId: ev.runId, agent: ev.agent, joinedAt: ev.ts }; members.set(ev.runId, m); }
    return m;
  };
  for (const ev of events) {
    switch (ev.kind) {
      case 'joined': { const m = ensure(ev); m.role = ev.role; m.task = ev.text; m.joinedAt = ev.ts; break; }
      case 'left': { const m = ensure(ev); m.leftAt = ev.ts; m.status = ev.status; break; }
      case 'step': ensure(ev).lastStep = ev.action; break;
      case 'done': ensure(ev).done = ev.summary; break;
      case 'claim':
        for (const p of ev.paths ?? []) {
          claims.set(`${ev.runId}\0${p}`, { runId: ev.runId, agent: ev.agent, path: p, since: ev.ts,
            expiresAt: ev.ts + (ev.ttlMs ?? DEFAULT_CLAIM_TTL_MS), note: ev.text });
        }
        break;
      case 'release':
        for (const p of ev.paths ?? []) claims.delete(`${ev.runId}\0${p}`);
        break;
      default: break;
    }
  }
  const active = [...claims.values()].filter((c) => c.expiresAt > now && !members.get(c.runId)?.leftAt);
  return { teamId, members: [...members.values()], claims: active, events };
}

function instancesOf(cwd: string, name: string): string[] {
  const dir = teamsDir(cwd);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => f.slice(0, -6))
    .filter((id) => TEAM_ID_RE.test(id) && teamNameOf(id) === name)
    .sort();
}

function isOpenChannel(cwd: string, id: string, now: number): boolean {
  const file = channelFile(cwd, id);
  let mtimeMs: number;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  const st = teamState(cwd, id, now);
  if (st.members.some((m) => !m.leftAt)) {
    const last = st.events.at(-1)?.ts ?? mtimeMs;
    return now - last <= REUSE_WINDOW_MS;
  }
  if (!st.events.some((e) => e.kind === 'left')) {
    const created = st.events[0]?.ts ?? mtimeMs;
    return now - created <= FRESH_EMPTY_WINDOW_MS;
  }
  return false;
}

export function resolveTeam(cwd: string, name: string, opts: { forceNew?: boolean; teamId?: string; now?: number } = {}): string {
  const now = opts.now ?? Date.now();
  if (opts.teamId !== undefined) {
    if (!existsSync(channelFile(cwd, opts.teamId))) throw new Error(`unknown team instance "${opts.teamId}"`);
    return opts.teamId;
  }
  if (!TEAM_NAME_RE.test(name)) throw new Error(`invalid team name "${name}" (use a-z, 0-9, -)`);
  if (!opts.forceNew) {
    for (const id of instancesOf(cwd, name).reverse()) {
      if (isOpenChannel(cwd, id, now)) return id;
    }
  }
  mkdirSync(teamsDir(cwd), { recursive: true, mode: 0o700 });
  const base = newTeamId(name, now);
  for (let i = 1; ; i++) {
    const id = i === 1 ? base : `${base}-${i}`;
    const file = channelFile(cwd, id);
    try {
      const fd = openSync(file, 'wx', 0o600);
      try {
        if (opts.now !== undefined) {
          const t = new Date(now);
          futimesSync(fd, t, t);
        }
      } finally {
        closeSync(fd);
      }
      return id;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        if (!opts.forceNew && isOpenChannel(cwd, id, now)) return id;
        continue;
      }
      throw err;
    }
  }
}

/** `done` summaries of the most recent earlier instance of the same team name. */
export function previousDone(cwd: string, name: string, excludeTeamId: string, max = 5): string[] {
  const prev = instancesOf(cwd, name).filter((id) => id !== excludeTeamId && id < excludeTeamId).at(-1);
  if (!prev) return [];
  return readEvents(cwd, prev)
    .filter((e) => e.kind === 'done' && e.summary)
    .slice(-max)
    .map((e) => `${e.agent}: ${e.summary!.replace(/\s+/g, ' ').slice(0, 200)}`);
}

export function findTeamOfRun(runId: string): { cwd: string; teamId: string } | undefined {
  const r = readRuns().find((x) => x.runId === runId);
  return r?.team ? { cwd: r.cwd, teamId: r.team } : undefined;
}
