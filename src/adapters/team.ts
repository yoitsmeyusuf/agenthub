import { existsSync, readdirSync, statSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Adapter, AgentEvent, Session, SessionFilter } from '../model.js';
import { matchesFilter, sessionId, summarize } from '../model.js';
import { dataDir, claudeProjectDirName } from '../paths.js';
import { readRuns } from '../run/store.js';
import type { TeamEvent, TeamEventKind } from '../team/channel.js';

export function teamEventSummary(kind: TeamEventKind, ev: TeamEvent): string {
  switch (kind) {
    case 'message': return `→ ${ev.to ?? 'all'}: ${ev.text ?? ''}`;
    case 'claim': return `⚑ ${ev.paths?.join(', ') ?? ''}`;
    case 'release': return `⚐ ${ev.paths?.join(', ') ?? ''}`;
    case 'step': return `· ${ev.action ?? ''}`;
    case 'interface_change': return `⇄ ${ev.symbol ?? ''} (${ev.file ?? ''})${ev.after ? `: ${ev.after}` : ''}`;
    case 'done': return `✓ ${ev.summary ?? ''}`;
    case 'ask': return `? ${ev.to ?? ev.text ?? ''}`;
    case 'answer': return `↩ ${ev.agent}`;
    case 'joined': return ev.text ? `+ ${ev.text}` : '+ joined';
    case 'left': return `- ${ev.status ?? 'left'}`;
    default: return ev.text ?? kind;
  }
}

export function teamAdapter(cwd = process.cwd(), dataRoot = dataDir()): Adapter {
  const warnings: string[] = [];
  const teamDir = join(dataRoot, 'teams', claudeProjectDirName(cwd));

  function teamFiles(): string[] {
    if (!existsSync(teamDir)) return [];
    try { return readdirSync(teamDir).filter((f) => f.endsWith('.jsonl')).map((f) => join(teamDir, f)); }
    catch (err) { warnings.push(`Team adapter could not read ${teamDir}: ${err instanceof Error ? err.message : String(err)}`); return []; }
  }

  function listSessions(f: SessionFilter): Promise<Session[]> {
    const runs = readRuns();
    const sessions = teamFiles().map((file): Session => {
      const teamId = basename(file, '.jsonl');
      const st = statSync(file);
      const members = new Set(runs.filter((r) => r.team === teamId).map((r) => r.agent));
      const title = `${teamId} · ${members.size || 1} member${members.size === 1 ? '' : 's'}`;
      return {
        id: sessionId('team', teamId), source: 'team', nativeId: teamId,
        project: cwd, title, agent: 'team', startedAt: st.birthtimeMs || st.mtimeMs,
        endedAt: st.mtimeMs, linkKind: 'none',
      };
    }).filter((s) => matchesFilter(s, f));
    return Promise.resolve(sessions);
  }

  async function readEvents(sessionIdValue: string): Promise<AgentEvent[]> {
    const teamId = sessionIdValue.startsWith('team:') ? sessionIdValue.slice(5) : sessionIdValue;
    const file = join(teamDir, `${teamId}.jsonl`);
    if (!existsSync(file)) return [];
    const events: AgentEvent[] = [];
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line) as TeamEvent;
        if (!ev.kind) continue;
        events.push({
          sessionId: sessionIdValue, source: 'team', ts: ev.ts,
          kind: 'team_msg', actor: ev.agent, summary: summarize(teamEventSummary(ev.kind, ev), 160),
          body: ev.text ?? ev.action ?? ev.observation,
        });
      } catch { /* skip malformed */ }
    }
    return events;
  }

  function watch(f: SessionFilter, cb: (e: AgentEvent, s: Session) => void, intervalMs = 1000): () => void {
    let stopped = false;
    const emitted = new Map<string, number>();
    const poll = async () => {
      if (stopped) return;
      for (const s of await listSessions(f)) {
        const events = await readEvents(s.id);
        const start = emitted.get(s.id) ?? 0;
        for (let i = start; i < events.length; i++) cb(events[i]!, s);
        emitted.set(s.id, events.length);
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), intervalMs);
    return () => { stopped = true; clearInterval(timer); };
  }

  return { source: 'team', warnings, listSessions, readEvents, watch };
}
