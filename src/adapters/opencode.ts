import { DatabaseSync } from 'node:sqlite';
import { opencodeDb } from '../paths.js';
import {
  matchesFilter,
  sessionId,
  summarize,
  type Adapter,
  type AgentEvent,
  type Session,
  type SessionFilter,
} from '../model.js';

function parseJson(value: unknown): any {
  if (typeof value !== 'string') return {};
  try { return JSON.parse(value); } catch { return {}; }
}

function openDb(dbPath: string): DatabaseSync | undefined {
  try {
    return new DatabaseSync(`file:${dbPath}?mode=ro`, { readOnly: true });
  } catch {
    return undefined;
  }
}

export function opencodeAdapter(dbPath = opencodeDb()): Adapter {
  const warnings: string[] = [];
  let warned = false;

  const warning = (err: unknown) => {
    if (!warned) {
      warned = true;
      warnings.push(`OpenCode adapter could not read database: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  async function listSessions(f: SessionFilter): Promise<Session[]> {
    const db = openDb(dbPath);
    if (!db) {
      warning(new Error(`database unavailable: ${dbPath}`));
      return [];
    }
    try {
      const rows = db.prepare(`SELECT id, parent_id, directory, title, slug, agent, model,
        tokens_input, tokens_output, cost, time_created, time_updated
        FROM session_v2`).all() as any[];
      const sessions = rows.map((r): Session => {
        const model = parseJson(r.model);
        const modelName = model.providerID && model.id
          ? `${model.providerID}/${model.id}`
          : undefined;
        const nativeId = String(r.id);
        const parentId = r.parent_id ? sessionId('opencode', String(r.parent_id)) : undefined;
        const input = Number(r.tokens_input ?? 0);
        const output = Number(r.tokens_output ?? 0);
        const hasTokens = r.tokens_input != null || r.tokens_output != null;
        return {
          id: sessionId('opencode', nativeId),
          source: 'opencode',
          nativeId,
          parentId,
          linkKind: parentId ? 'exact' : 'none',
          project: r.directory ? String(r.directory) : '',
          title: r.title ? String(r.title) : r.slug ? String(r.slug) : nativeId,
          agent: r.agent ? String(r.agent) : undefined,
          model: modelName,
          startedAt: Number(r.time_created ?? 0),
          endedAt: r.time_updated != null ? Number(r.time_updated) : undefined,
          tokens: hasTokens ? { input, output } : undefined,
          cost: r.cost != null ? Number(r.cost) : undefined,
        };
      });
      return sessions.filter(s => matchesFilter(s, f));
    } catch (err) {
      warning(err);
      return [];
    } finally {
      db.close();
    }
  }

  async function readEvents(sessionIdValue: string): Promise<AgentEvent[]> {
    const db = openDb(dbPath);
    if (!db) {
      warning(new Error(`database unavailable: ${dbPath}`));
      return [];
    }
    try {
      const nativeId = sessionIdValue.startsWith('opencode:')
        ? sessionIdValue.slice('opencode:'.length)
        : sessionIdValue;
      const events: Array<AgentEvent & { order: number }> = [];

      const messages = db.prepare(`SELECT session_id, type, seq, data, time_created
        FROM session_message WHERE session_id = ?`).all(nativeId) as any[];
      for (const r of messages) {
        const data = parseJson(r.data);
        if (r.type === 'user') {
          const text = typeof data.text === 'string' ? data.text : '';
          events.push({
            sessionId: sessionIdValue, source: 'opencode', ts: Number(r.time_created ?? 0),
            kind: 'user_msg', actor: 'user', summary: summarize(text), body: text,
            order: Number(r.seq ?? 0),
          });
        } else if (r.type === 'idle' && data.outcome !== 'succeeded') {
          events.push({
            sessionId: sessionIdValue, source: 'opencode', ts: Number(r.time_created ?? 0),
            kind: 'error', actor: 'opencode', summary: summarize(String(data.outcome ?? 'idle')), body: r.data,
            order: Number(r.seq ?? 0),
          });
        }
      }

      const parts = db.prepare(`SELECT message_id, session_id, ordinal, type, call_id, data, time_created
        FROM session_part WHERE session_id = ?`).all(nativeId) as any[];
      for (const r of parts) {
        const data = parseJson(r.data);
        const ts = Number(r.time_created ?? 0);
        const ordinal = Number(r.ordinal ?? 0);
        if (r.type === 'text') {
          const text = typeof data.text === 'string' ? data.text : '';
          events.push({
            sessionId: sessionIdValue, source: 'opencode', ts,
            kind: 'assistant_msg', actor: 'assistant', summary: summarize(text), body: text,
            order: ordinal,
          });
        } else if (r.type === 'tool') {
          const state = data.state ?? {};
          const name = typeof data.name === 'string' ? data.name : 'tool';
          const input = state.input;
          const inputText = typeof input === 'string' ? input : JSON.stringify(input ?? '');
          events.push({
            sessionId: sessionIdValue, source: 'opencode', ts,
            kind: name === 'task' ? 'delegation' : 'tool_call', actor: 'assistant',
            summary: summarize(`${name} ${inputText}`, 160), body: inputText,
            toolName: name, callId: r.call_id ? String(r.call_id) : undefined,
            order: ordinal,
          });

          if (state.status === 'completed' || state.status === 'error') {
            const content = Array.isArray(state.content) ? state.content : [];
            const text = content
              .map((item: any) => typeof item?.text === 'string' ? item.text : '')
              .filter(Boolean)
              .join('\n');
            events.push({
              sessionId: sessionIdValue, source: 'opencode', ts,
              kind: 'tool_result', actor: 'tool', summary: summarize(text), body: text,
              toolName: name, callId: r.call_id ? String(r.call_id) : undefined,
              order: ordinal + 0.5,
            });
          }
        }
      }

      const { order: _order, ...rest } = { order: 0 };
      return events
        .sort((a, b) => a.ts - b.ts || a.order - b.order)
        .map(({ order, ...event }) => event);
    } catch (err) {
      warning(err);
      return [];
    } finally {
      db.close();
    }
  }

  const eventKey = (event: AgentEvent): string =>
    `${event.sessionId}:${(event as any).callId ?? ''}:${event.ts}:${event.kind}:${event.toolName ?? ''}:${event.summary}`;

  function watch(f: SessionFilter, cb: (e: AgentEvent, s: Session) => void, intervalMs = 1000): () => void {
    let lastSeen = 0;
    let stopped = false;
    let timer: NodeJS.Timeout;
    let seeded = false;
    const emitted = new Set<string>();

    const emit = (event: AgentEvent, session: Session) => {
      const key = eventKey(event);
      if (emitted.has(key)) return;
      emitted.add(key);
      cb(event, session);
    };

    const poll = async () => {
      if (stopped) return;
      const db = openDb(dbPath);
      if (!db) return;
      try {
        if (!seeded) {
          const row = db.prepare(`SELECT MAX(COALESCE(time_updated, time_created, 0)) AS m FROM session_v2`).get() as any;
          lastSeen = Number(row?.m ?? 0);
          // Remember pre-existing events without emitting them. Part updates (e.g. a tool
          // call completing) keep their original time_created, so a later tool_result can
          // have a ts <= lastSeen while still being a new event.
          const ids = db.prepare(`SELECT id FROM session_v2`).all() as any[];
          for (const r of ids) {
            for (const event of await readEvents(sessionId('opencode', String(r.id)))) {
              emitted.add(eventKey(event));
            }
          }
          seeded = true;
          return;
        }
        const since = lastSeen;
        const rows = db.prepare(`SELECT id, time_updated, time_created FROM session_v2
          WHERE time_updated > ? OR time_created > ?`).all(since, since) as any[];
        let maxTs = lastSeen;
        for (const row of rows) {
          maxTs = Math.max(maxTs, Number(row.time_updated ?? 0), Number(row.time_created ?? 0));
          const nativeId = String(row.id);
          const sId = sessionId('opencode', nativeId);
          const sessions = await listSessions(f);
          const session = sessions.find(s => s.id === sId);
          if (!session) continue;
          const events = await readEvents(sId);
          // Emit every unseen event of a changed session; dedup via `emitted` prevents
          // re-emitting events (including tool_call/tool_result) on later polls.
          for (const event of events) emit(event, session);
        }
        lastSeen = maxTs;
      } catch (err) {
        warning(err);
      } finally {
        db.close();
      }
    };

    timer = setInterval(poll, intervalMs);
    void poll();
    return () => { stopped = true; clearInterval(timer); };
  }

  return { source: 'opencode', warnings, listSessions, readEvents, watch };
}
