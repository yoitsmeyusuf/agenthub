import { existsSync, readFileSync } from 'node:fs';
import type { Adapter, AgentEvent, Session, SessionFilter } from '../model.js';
import { matchesFilter, sessionId, summarize } from '../model.js';
import { readRuns } from '../run/store.js';

export function apiAdapter(): Adapter {
  const warnings: string[] = [];

  async function listSessions(f: SessionFilter): Promise<Session[]> {
    const sessions: Session[] = readRuns().map((r): Session => ({
      id: sessionId('api', r.runId),
      source: 'api',
      nativeId: r.runId,
      parentId: r.parentClaudeSession ? sessionId('claude', r.parentClaudeSession) : undefined,
      linkKind: r.parentLink,
      project: r.cwd,
      title: `${r.agent}: ${summarize(r.task)}`,
      agent: r.agent,
      startedAt: r.ts,
      endedAt: r.endedAt,
      tokens: r.tokens,
      meta: {
        ...(r.childSource && r.childSessionId ? { childSource: r.childSource, childSessionId: r.childSessionId } : {}),
        ...(r.team ? { team: r.team } : {}),
        ...(r.parentRun ? { parentRun: r.parentRun } : {}),
      },
    }));
    return sessions.filter((s) => matchesFilter(s, f));
  }

  async function readEvents(id: string): Promise<AgentEvent[]> {
    const nativeId = id.startsWith('api:') ? id.slice(4) : id;
    const r = readRuns().find((x) => x.runId === nativeId);
    if (!r) return [];

    const events: AgentEvent[] = [{
      sessionId: id,
      source: 'api',
      ts: r.ts,
      kind: 'user_msg',
      actor: 'user',
      summary: summarize(r.task),
      body: r.task,
    }];

    if (r.eventsFile && existsSync(r.eventsFile)) {
      for (const line of readFileSync(r.eventsFile, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const x = JSON.parse(line) as Record<string, unknown>;
          const type = String(x.type ?? '').toLowerCase();
          let kind: AgentEvent['kind'] = 'assistant_msg';
          if (type.includes('tool') || type === 'tool_call') kind = 'tool_call';
          else if (type.includes('error') || type === 'error') kind = 'error';
          else if (type.includes('delegate') || type === 'delegation') kind = 'delegation';
          const text = typeof x.text === 'string'
            ? x.text
            : typeof x.content === 'string'
              ? x.content
              : JSON.stringify(x);
          events.push({
            sessionId: id,
            source: 'api',
            ts: typeof x.ts === 'number' ? x.ts : r.ts,
            kind,
            actor: 'api',
            summary: summarize(text),
            body: text,
            toolName: typeof x.toolName === 'string' ? x.toolName : undefined,
            callId: typeof x.callId === 'string' ? x.callId : undefined,
          });
        } catch {
          // Skip malformed stream lines.
        }
      }
    }

    if (r.status === 'failed' && r.error) {
      events.push({ sessionId: id, source: 'api', ts: r.endedAt ?? r.ts, kind: 'error', actor: 'api', summary: r.error, body: r.error });
    } else if (r.outputFile && existsSync(r.outputFile)) {
      const text = readFileSync(r.outputFile, 'utf8');
      if (text) events.push({ sessionId: id, source: 'api', ts: r.endedAt ?? r.ts, kind: 'assistant_msg', actor: r.agent, summary: summarize(text), body: text });
    } else if (r.error) {
      events.push({ sessionId: id, source: 'api', ts: r.endedAt ?? r.ts, kind: 'error', actor: 'api', summary: r.error, body: r.error });
    }
    return events;
  }

  function watch(f: SessionFilter, cb: (e: AgentEvent, s: Session) => void, intervalMs = 1000): () => void {
    let stopped = false;
    const emitted = new Map<string, number>(); // sessionId -> next index to emit

    const poll = () => {
      if (stopped) return;
      void (async () => {
        const sessions = await listSessions(f);
        for (const s of sessions) {
          const events = await readEvents(s.id);
          const start = emitted.get(s.id) ?? 0;
          if (events.length > start) {
            for (let i = start; i < events.length; i++) cb(events[i]!, s);
            emitted.set(s.id, events.length);
          }
        }
      })();
    };
    const timer = setInterval(poll, intervalMs);
    poll();
    return () => { stopped = true; clearInterval(timer); };
  }

  return { source: 'api', warnings, listSessions, readEvents, watch };
}
